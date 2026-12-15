package com.unifiedanalytics.core

import java.io.IOException
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone

/**
 * The platform-independent heart of the Android SDK. It mirrors the web SDK's core:
 * events are queued, saved to disk, sent in batches with the same `eventId` on every retry
 * (the server ignores duplicates, so retries never double count), and retried with backoff.
 *
 * Threading: every public method just hands work to [Environment.worker]; state is only touched
 * there. Methods can be called from any thread and return immediately, except [flushAndWait].
 */
class AnalyticsCore(private val config: Config, private val env: Environment) {

    private sealed class Outcome {
        object Ok : Outcome()
        object Drop : Outcome()
        object Fatal : Outcome()
        class Retry(val afterMs: Long?) : Outcome()
    }

    private class Event(
        val eventId: String,
        val type: String,
        val name: String,
        val path: String?,
        val timestamp: String,
        val timestampMs: Long,
        val properties: Map<String, Any?>?,
    ) {
        fun toMap(): Map<String, Any?> {
            val m = LinkedHashMap<String, Any?>()
            m["eventId"] = eventId
            m["type"] = type
            m["name"] = name
            if (path != null) m["path"] = path
            m["timestamp"] = timestamp
            if (properties != null) m["properties"] = properties
            return m
        }
    }

    // ---- state, touched only on the worker ----
    private var queue = ArrayList<Event>()
    private var anonymousId: String? = null
    private var consent: String? = null // "granted", "denied" or null
    private var attempts = 0
    private var timer: Cancelable? = null
    private var flushing = false
    private var destroyed = false

    // ---- readable from any thread ----
    @Volatile private var disabledByServer = false
    @Volatile private var pendingCount = 0
    @Volatile private var enabledNow = false

    private val url: String
    private val flushIntervalMs = maxOf(250L, config.flushIntervalMs)
    private val maxBatch = config.maxBatchSize.coerceIn(1, MAX_BATCH)

    init {
        require(API_KEY.matches(config.apiKey)) { "Unified Analytics: apiKey must be a tracking key that starts with \"ua_\"." }
        val base = config.endpoint.trim().trimEnd('/')
        require(base.startsWith("https://") || base.startsWith("http://")) {
            "Unified Analytics: endpoint must be a full URL such as \"https://analytics.example.com\"."
        }
        url = "$base/v1/collect"
        post { load() }
    }

    // ------------------------------------------------------------------ public API

    fun track(name: String, properties: Map<String, Any?>? = null) {
        val n = name.trim().take(MAX_NAME)
        if (n.isEmpty()) return env.log("track() needs an event name")
        post { enqueue(build("custom", n, null, properties)) }
    }

    /** A screen was shown. The screen name is stored as the event's path. */
    fun screen(name: String, properties: Map<String, Any?>? = null) {
        val n = name.trim().take(MAX_NAME)
        if (n.isEmpty()) return env.log("screen() needs a screen name")
        post { enqueue(build("screen_view", "screen_view", n, properties)) }
    }

    /** An app lifecycle event such as `app_opened` or `app_backgrounded`. */
    fun lifecycle(name: String, properties: Map<String, Any?>? = null) {
        val n = name.trim().take(MAX_NAME)
        if (n.isEmpty()) return env.log("lifecycle() needs an event name")
        post { enqueue(build("app_lifecycle", n, null, properties)) }
    }

    /** Sends queued events soon, without blocking the caller. */
    fun flush() = post { run() }

    /** Like [flush] but waits for it to finish (use in tests and when the process is about to end). */
    fun flushAndWait(timeoutMs: Long = 10_000) {
        val latch = java.util.concurrent.CountDownLatch(1)
        post {
            try { run() } finally { latch.countDown() }
        }
        latch.await(timeoutMs, java.util.concurrent.TimeUnit.MILLISECONDS)
    }

    /** Saves unsent events and tries to send them now. Call when the app goes to the background. */
    fun flushOnExit() = post {
        if (enabled() && queue.isNotEmpty()) {
            persist()
            run()
        }
    }

    fun grantConsent() = post {
        consent = "granted"
        env.store.set(KEY_CONSENT, "granted")
        refreshEnabled()
        if (queue.isNotEmpty()) schedule(flushIntervalMs)
    }

    /** Stops collecting, discards queued events and forgets this device's anonymous id. */
    fun revokeConsent() = post {
        consent = "denied"
        env.store.set(KEY_CONSENT, "denied")
        forgetEverything()
    }

    /** Forgets this device's anonymous id and queued events (for example on logout). Collection continues. */
    fun reset() = post { forgetEverything() }

    fun isEnabled(): Boolean = enabledNow
    fun pending(): Int = pendingCount

    fun shutdown() = post {
        destroyed = true
        timer?.cancel()
        timer = null
        refreshEnabled()
    }

    // ------------------------------------------------------------------ internals (worker only)

    private fun post(task: () -> Unit) = env.worker.execute {
        try {
            task()
        } catch (t: Throwable) {
            // An analytics library must never crash the app.
            env.log("internal error: ${t.javaClass.simpleName}: ${t.message}")
        }
    }

    private fun enabled(): Boolean {
        if (disabledByServer || destroyed) return false
        if (consent == "denied") return false
        if (config.requireConsent && consent != "granted") return false
        return true
    }

    private fun refreshEnabled() {
        enabledNow = enabled()
        pendingCount = queue.size
    }

    private fun load() {
        consent = env.store.get(KEY_CONSENT)?.takeIf { it == "granted" || it == "denied" }
        anonymousId = env.store.get(KEY_AID)?.takeIf { ID.matches(it) }
        val saved = env.store.get(KEY_QUEUE)
        if (saved != null) {
            try {
                val list = Json.parse(saved) as? List<*> ?: emptyList<Any?>()
                val now = env.clock.nowMillis()
                for (item in list) {
                    val e = decode(item) ?: continue
                    if (now - e.timestampMs < MAX_LOCAL_AGE_MS) queue.add(e)
                }
            } catch (_: Json.ParseException) {
                env.store.remove(KEY_QUEUE) // corrupt: start clean
            }
        }
        refreshEnabled()
        if (queue.isNotEmpty() && enabled()) schedule(flushIntervalMs)
    }

    private fun decode(item: Any?): Event? {
        val m = item as? Map<*, *> ?: return null
        val id = m["eventId"] as? String ?: return null
        val type = m["type"] as? String ?: return null
        val name = m["name"] as? String ?: return null
        val ts = m["timestamp"] as? String ?: return null
        if (!ID.matches(id)) return null
        val ms = parseTimestamp(ts) ?: return null
        @Suppress("UNCHECKED_CAST")
        return Event(id, type, name, m["path"] as? String, ts, ms, m["properties"] as? Map<String, Any?>)
    }

    private fun anonymousId(): String {
        anonymousId?.let { return it }
        val fresh = env.randomId()
        anonymousId = fresh
        env.store.set(KEY_AID, fresh)
        return fresh
    }

    private fun build(type: String, name: String, path: String?, properties: Map<String, Any?>?): Event {
        val now = env.clock.nowMillis()
        return Event(env.randomId(), type, name, path, formatTimestamp(now), now, clean(properties))
    }

    private fun clean(properties: Map<String, Any?>?): Map<String, Any?>? {
        if (properties == null || properties.isEmpty()) return null
        return try {
            @Suppress("UNCHECKED_CAST")
            Json.parse(Json.stringify(properties)) as? Map<String, Any?>
        } catch (e: IllegalArgumentException) {
            env.log("ignored properties that are not plain JSON data: ${e.message}")
            null
        }
    }

    private fun enqueue(event: Event) {
        if (!enabled()) return
        if (Json.stringify(event.toMap()).length > MAX_EVENT_BYTES) return env.log("dropped an oversized event ${event.name}")
        anonymousId() // make sure the id exists before the first send
        queue.add(event)
        if (queue.size > MAX_QUEUE) queue.removeAt(0)
        pendingCount = queue.size
        if (queue.size >= maxBatch && attempts == 0) run()
        else if (timer == null && attempts == 0) schedule(flushIntervalMs)
    }

    private fun persist() {
        if (queue.isEmpty()) env.store.remove(KEY_QUEUE)
        else env.store.set(KEY_QUEUE, Json.stringify(queue.map { it.toMap() }))
    }

    private fun schedule(ms: Long) {
        if (destroyed || disabledByServer) return
        timer?.cancel()
        timer = env.worker.schedule(ms) {
            timer = null
            post { run() }
        }
    }

    private fun forgetEverything() {
        queue = ArrayList()
        anonymousId = null
        env.store.remove(KEY_QUEUE)
        env.store.remove(KEY_AID)
        timer?.cancel()
        timer = null
        refreshEnabled()
    }

    private fun takeBatch(): List<Event> {
        val batch = ArrayList<Event>()
        var bytes = 0
        for (e in queue) {
            val size = Json.stringify(e.toMap()).length + 1
            if (batch.size >= maxBatch) break
            if (batch.isNotEmpty() && bytes + size > MAX_BODY_BYTES) break
            batch.add(e)
            bytes += size
        }
        return batch
    }

    private fun body(batch: List<Event>): String {
        val d = env.device()
        val ctx = LinkedHashMap<String, Any?>()
        d.os?.let { ctx["os"] = it.take(64) }
        d.osVersion?.let { ctx["osVersion"] = it.take(32) }
        d.deviceType?.let { ctx["deviceType"] = it }
        d.appVersion?.let { ctx["appVersion"] = it.take(32) }
        d.language?.takeIf { LANGUAGE.matches(it) }?.let { ctx["language"] = it }
        val envelope = LinkedHashMap<String, Any?>()
        envelope["anonymousId"] = anonymousId()
        if (ctx.isNotEmpty()) envelope["context"] = ctx
        envelope["events"] = batch.map { it.toMap() }
        return Json.stringify(envelope)
    }

    private fun send(batch: List<Event>): Outcome {
        val result = try {
            env.transport.post(url, mapOf("content-type" to "application/json", "x-api-key" to config.apiKey), body(batch))
        } catch (e: IOException) {
            env.log("network error, will retry: ${e.message}")
            return Outcome.Retry(null)
        }
        val s = result.status
        return when {
            s in 200..299 -> Outcome.Ok
            s == 401 || s == 403 -> {
                env.log("the server refused the key (HTTP $s); tracking is switched off")
                Outcome.Fatal
            }
            s == 429 || s == 408 || s >= 500 -> Outcome.Retry(result.retryAfterSeconds?.takeIf { it > 0 }?.times(1000))
            else -> {
                env.log("the server rejected a batch (HTTP $s); dropping it")
                Outcome.Drop
            }
        }
    }

    private fun retryDelay(afterMs: Long?): Long {
        val exp = minOf(60_000.0, 1000.0 * Math.pow(2.0, (attempts - 1).toDouble()))
        val jittered = exp * (0.75 + env.random() * 0.5)
        return minOf(300_000L, maxOf(jittered.toLong(), afterMs ?: 0L))
    }

    private fun run() {
        if (flushing) return
        flushing = true
        try {
            timer?.cancel()
            timer = null
            while (queue.isNotEmpty() && enabled()) {
                val batch = takeBatch()
                when (val outcome = send(batch)) {
                    is Outcome.Fatal -> {
                        disabledByServer = true
                        queue = ArrayList()
                        env.store.remove(KEY_QUEUE)
                        refreshEnabled()
                        return
                    }
                    is Outcome.Retry -> {
                        attempts += 1
                        persist()
                        schedule(retryDelay(outcome.afterMs))
                        return
                    }
                    else -> {
                        attempts = 0
                        val sent = batch.toHashSet()
                        queue.removeAll { it in sent }
                        pendingCount = queue.size
                    }
                }
            }
            persist()
            if (queue.isNotEmpty() && enabled()) schedule(flushIntervalMs)
        } finally {
            flushing = false
            refreshEnabled()
        }
    }

    // ------------------------------------------------------------------ helpers

    private fun formatTimestamp(ms: Long): String = timestampFormat().format(Date(ms))

    private fun parseTimestamp(text: String): Long? = try {
        timestampFormat().parse(text)?.time
    } catch (_: java.text.ParseException) {
        null
    }

    private fun timestampFormat() = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US).apply {
        timeZone = TimeZone.getTimeZone("UTC")
        isLenient = false
    }

    companion object {
        const val MAX_BATCH = 50
        const val MAX_QUEUE = 1000
        private const val MAX_NAME = 100
        private const val MAX_BODY_BYTES = 60_000
        private const val MAX_EVENT_BYTES = 30_000
        private const val MAX_LOCAL_AGE_MS = (6.5 * 86_400_000).toLong() // the server refuses events older than 7 days
        private const val KEY_AID = "aid"
        private const val KEY_CONSENT = "consent"
        private const val KEY_QUEUE = "queue"
        private val ID = Regex("^[A-Za-z0-9_-]{8,64}$")
        private val LANGUAGE = Regex("^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8}){0,3}$")
        private val API_KEY = Regex("^ua_[A-Za-z0-9_-]{8}_[A-Za-z0-9_-]{43}$")
    }
}
