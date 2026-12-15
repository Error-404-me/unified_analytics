package com.unifiedanalytics.core

import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.ScheduledThreadPoolExecutor
import java.util.concurrent.TimeUnit

/** Plain-JVM implementations of the ports. They work on Android and in unit tests alike. */

/** Sends requests with `HttpURLConnection`: no third-party HTTP library, no cookies, no redirects. */
class HttpUrlConnectionTransport(
    private val connectTimeoutMs: Int = 10_000,
    private val readTimeoutMs: Int = 15_000,
) : Transport {
    @Throws(IOException::class)
    override fun post(url: String, headers: Map<String, String>, body: String): HttpResult {
        val connection = URL(url).openConnection() as HttpURLConnection
        try {
            connection.requestMethod = "POST"
            connection.connectTimeout = connectTimeoutMs
            connection.readTimeout = readTimeoutMs
            connection.useCaches = false
            connection.instanceFollowRedirects = false
            connection.doOutput = true
            for ((k, v) in headers) connection.setRequestProperty(k, v)
            val bytes = body.toByteArray(Charsets.UTF_8)
            connection.setFixedLengthStreamingMode(bytes.size)
            connection.outputStream.use { it.write(bytes) }
            val status = connection.responseCode
            // Drain the body so the connection can be reused.
            val stream = if (status >= 400) connection.errorStream else connection.inputStream
            stream?.use { while (it.read(DRAIN) >= 0) { /* discard */ } }
            val retryAfter = connection.getHeaderField("Retry-After")?.trim()?.toLongOrNull()
            return HttpResult(status, retryAfter)
        } finally {
            connection.disconnect()
        }
    }

    private companion object {
        val DRAIN = ByteArray(1024)
    }
}

/** One daemon thread that runs tasks in order. Daemon, so it never keeps the app process alive. */
class SingleThreadWorker(name: String = "unified-analytics") : Worker {
    private val executor = ScheduledThreadPoolExecutor(1) { r ->
        Thread(r, name).apply { isDaemon = true }
    }.apply {
        setRemoveOnCancelPolicy(true)
        setKeepAliveTime(10, TimeUnit.SECONDS)
        allowCoreThreadTimeOut(true)
    }

    override fun execute(task: Runnable) {
        try {
            executor.execute(task)
        } catch (_: java.util.concurrent.RejectedExecutionException) {
            // shut down: ignore
        }
    }

    override fun schedule(delayMs: Long, task: Runnable): Cancelable {
        val future: ScheduledFuture<*>? = try {
            executor.schedule(task, delayMs, TimeUnit.MILLISECONDS)
        } catch (_: java.util.concurrent.RejectedExecutionException) {
            null
        }
        return object : Cancelable {
            override fun cancel() {
                future?.cancel(false)
            }
        }
    }
}
