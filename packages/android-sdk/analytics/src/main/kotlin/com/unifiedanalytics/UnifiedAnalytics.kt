package com.unifiedanalytics

import android.app.Activity
import android.app.Application
import android.app.UiModeManager
import android.content.Context
import android.content.SharedPreferences
import android.content.res.Configuration
import android.os.Build
import android.os.Bundle
import com.unifiedanalytics.core.AnalyticsCore
import com.unifiedanalytics.core.Config
import com.unifiedanalytics.core.DeviceContext
import com.unifiedanalytics.core.Environment
import com.unifiedanalytics.core.HttpUrlConnectionTransport
import com.unifiedanalytics.core.KeyValueStore
import com.unifiedanalytics.core.SingleThreadWorker
import java.util.Locale

/**
 * Unified Analytics for Android.
 *
 *     class App : Application() {
 *         override fun onCreate() {
 *             super.onCreate()
 *             UnifiedAnalytics.init(this, apiKey = "ua_...", endpoint = "https://analytics.example.com")
 *         }
 *     }
 *
 *     UnifiedAnalytics.screen("Home")
 *     UnifiedAnalytics.track("add_to_cart", mapOf("sku" to "A1"))
 *
 * Nothing here blocks the main thread or throws into your app. No advertising id, no IP address and no
 * personal data is collected: a random id is generated on first launch and stored on the device.
 */
object UnifiedAnalytics {

    class Options(
        /** Your app's version. Defaults to the `versionName` from the manifest. */
        val appVersion: String? = null,
        val flushIntervalMs: Long = 5_000,
        val maxBatchSize: Int = 20,
        /** Collect nothing until [grantConsent] is called. */
        val requireConsent: Boolean = false,
        /** Send app_opened / app_foregrounded / app_backgrounded events. */
        val trackLifecycle: Boolean = true,
        /** Send a screen view whenever an Activity is shown (named after its class). Off by default: use [screen]. */
        val trackActivityScreens: Boolean = false,
        val debug: Boolean = false,
    )

    @Volatile private var core: AnalyticsCore? = null
    private val lock = Any()

    /**
     * Start tracking. Call once, in `Application.onCreate()`. Calling it again does nothing.
     * Throws [IllegalArgumentException] for a malformed key or endpoint (a programmer error).
     */
    @JvmStatic
    @JvmOverloads
    fun init(context: Context, apiKey: String, endpoint: String, options: Options = Options()) {
        synchronized(lock) {
            if (core != null) return
            val app = context.applicationContext as Application
            val device = deviceContext(app, options.appVersion)
            val env = Environment(
                transport = HttpUrlConnectionTransport(),
                store = PreferencesStore(app.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)),
                worker = SingleThreadWorker(),
                device = { device },
                log = { if (options.debug) android.util.Log.d(TAG, it) },
            )
            val created = AnalyticsCore(
                Config(apiKey, endpoint, options.flushIntervalMs, options.maxBatchSize, options.requireConsent),
                env,
            )
            core = created
            if (options.trackLifecycle || options.trackActivityScreens) {
                app.registerActivityLifecycleCallbacks(LifecycleTracker(created, options))
            }
        }
    }

    /** A custom event, for example `track("add_to_cart", mapOf("sku" to "A1"))`. Properties must be plain JSON data. */
    @JvmStatic @JvmOverloads
    fun track(name: String, properties: Map<String, Any?>? = null) = withCore { it.track(name, properties) }

    /** A screen was shown, for example `screen("Checkout")`. */
    @JvmStatic @JvmOverloads
    fun screen(name: String, properties: Map<String, Any?>? = null) = withCore { it.screen(name, properties) }

    /** Send queued events now (they are also sent automatically every few seconds). */
    @JvmStatic fun flush() = withCore { it.flush() }

    /** Start collecting after the user agrees (needed when `requireConsent` is true). */
    @JvmStatic fun grantConsent() = withCore { it.grantConsent() }

    /** Stop collecting, delete queued events and forget this device's anonymous id. */
    @JvmStatic fun revokeConsent() = withCore { it.revokeConsent() }

    /** Forget this device's anonymous id (for example on logout). */
    @JvmStatic fun reset() = withCore { it.reset() }

    @JvmStatic fun isEnabled(): Boolean = core?.isEnabled() ?: false

    private inline fun withCore(block: (AnalyticsCore) -> Unit) {
        val c = core
        if (c == null) android.util.Log.w(TAG, "Call UnifiedAnalytics.init() first.") else block(c)
    }

    // ---------------------------------------------------------------------------------------------

    private const val TAG = "UnifiedAnalytics"
    private const val PREFS_NAME = "unified_analytics"

    private class PreferencesStore(private val prefs: SharedPreferences) : KeyValueStore {
        override fun get(key: String): String? = prefs.getString(key, null)
        override fun set(key: String, value: String) = prefs.edit().putString(key, value).apply()
        override fun remove(key: String) = prefs.edit().remove(key).apply()
    }

    private fun deviceContext(app: Application, appVersionOverride: String?): DeviceContext {
        val config = app.resources.configuration
        val ui = app.getSystemService(Context.UI_MODE_SERVICE) as? UiModeManager
        val type = when {
            ui?.currentModeType == Configuration.UI_MODE_TYPE_TELEVISION -> "tv"
            config.smallestScreenWidthDp >= 600 -> "tablet"
            else -> "mobile"
        }
        val version = appVersionOverride ?: try {
            @Suppress("DEPRECATION")
            app.packageManager.getPackageInfo(app.packageName, 0).versionName
        } catch (_: Exception) {
            null
        }
        val tag = Locale.getDefault().toLanguageTag()
        return DeviceContext(
            os = "Android",
            osVersion = Build.VERSION.RELEASE,
            deviceType = type,
            appVersion = version,
            language = tag.takeIf { it != "und" },
        )
    }

    private class LifecycleTracker(private val core: AnalyticsCore, private val options: Options) :
        Application.ActivityLifecycleCallbacks {
        private var started = 0
        private var openedOnce = false

        override fun onActivityStarted(activity: Activity) {
            if (started++ == 0 && options.trackLifecycle) {
                core.lifecycle(if (openedOnce) "app_foregrounded" else "app_opened")
                openedOnce = true
            }
        }

        override fun onActivityStopped(activity: Activity) {
            // A rotation stops and restarts the Activity: that is not leaving the app.
            if (activity.isChangingConfigurations) { started--; return }
            if (--started == 0 && options.trackLifecycle) {
                core.lifecycle("app_backgrounded")
                core.flushOnExit()
            }
        }

        override fun onActivityResumed(activity: Activity) {
            if (options.trackActivityScreens) core.screen(activity.javaClass.simpleName)
        }

        override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) = Unit
        override fun onActivityPaused(activity: Activity) = Unit
        override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) = Unit
        override fun onActivityDestroyed(activity: Activity) = Unit
    }
}
