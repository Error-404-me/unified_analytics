package com.unifiedanalytics.core

import java.io.IOException

/**
 * Everything the core needs from the outside world. On Android these are backed by SharedPreferences,
 * HttpURLConnection and a background thread (see the `com.unifiedanalytics` package); in tests they are fakes.
 */

/** The result of one HTTP request. [retryAfterSeconds] comes from a `Retry-After` header, if any. */
class HttpResult(val status: Int, val retryAfterSeconds: Long? = null)

interface Transport {
    /** Blocking. Throws [IOException] when the network fails. Never called on the main thread. */
    @Throws(IOException::class)
    fun post(url: String, headers: Map<String, String>, body: String): HttpResult
}

interface KeyValueStore {
    fun get(key: String): String?
    fun set(key: String, value: String)
    fun remove(key: String)
}

interface Cancelable {
    fun cancel()
}

/**
 * A single worker thread. The core only touches its state from tasks run here, so it needs no locks.
 * [execute] runs soon, [schedule] runs later; tasks run one at a time, in order.
 */
interface Worker {
    fun execute(task: Runnable)
    fun schedule(delayMs: Long, task: Runnable): Cancelable
}

interface Clock {
    fun nowMillis(): Long
}

/** Device details sent with each batch. All optional; the server stores what it gets. */
data class DeviceContext(
    val os: String? = null,
    val osVersion: String? = null,
    /** One of: mobile, tablet, tv, desktop, other. */
    val deviceType: String? = null,
    val appVersion: String? = null,
    /** A language tag such as `en-US`. */
    val language: String? = null,
)

class Environment(
    val transport: Transport,
    val store: KeyValueStore,
    val worker: Worker,
    val clock: Clock = object : Clock { override fun nowMillis() = System.currentTimeMillis() },
    val randomId: () -> String = { java.util.UUID.randomUUID().toString() },
    /** A number in [0, 1) used for retry jitter. */
    val random: () -> Double = { Math.random() },
    val device: () -> DeviceContext = { DeviceContext() },
    val log: (String) -> Unit = {},
)

data class Config(
    /** Tracking key from the dashboard (`ua_...`). It can only submit events for its own project. */
    val apiKey: String,
    /** Base URL of your analytics API, such as `https://analytics.example.com`. */
    val endpoint: String,
    val flushIntervalMs: Long = 5_000,
    /** Events per request, 1 to 50. */
    val maxBatchSize: Int = 20,
    /** Collect nothing until [AnalyticsCore.grantConsent] is called. */
    val requireConsent: Boolean = false,
)
