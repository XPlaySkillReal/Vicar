package io.github.xplayskillreal.vicar

import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.provider.Settings
import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodCall
import io.flutter.plugin.common.MethodChannel

/** The Flutter app, plus the bridge to what lives natively (lib/platform.dart). */
class MainActivity : FlutterActivity() {
    companion object {
        const val EXTRA_OPEN = "open"

        /** The app is on screen: notifications wait unless the user wants them anyway. */
        @Volatile var inFront = false
            private set
    }

    private var channel: MethodChannel? = null
    private var pendingOpen: String? = null
    private var pendingLink: String? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (savedInstanceState == null) takeIntent(intent)
        if (Store.backgroundEnabled(this) && Store.load(this) != null) {
            try {
                NotifyService.start(this)
            } catch (_: Exception) {
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        takeIntent(intent)
        channel?.invokeMethod("intent", null)
    }

    override fun onResume() {
        super.onResume()
        inFront = true
    }

    override fun onPause() {
        inFront = false
        super.onPause()
    }

    override fun onStop() {
        super.onStop()
        if (!inFront) Notifications.showLater(this)
    }

    private fun takeIntent(intent: Intent?) {
        intent ?: return
        intent.getStringExtra(EXTRA_OPEN)?.let { pendingOpen = it }
        val data = intent.data
        if (intent.action == Intent.ACTION_VIEW && data?.scheme == "vicar") pendingLink = data.toString()
    }

    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)
        channel = MethodChannel(flutterEngine.dartExecutor.binaryMessenger, "vicar/native").also {
            it.setMethodCallHandler(::onCall)
        }
        Updater.onProgress = { percent -> channel?.invokeMethod("updateProgress", percent) }
        Updater.onFailed = { message -> channel?.invokeMethod("updateFailed", message) }
    }

    private fun onCall(call: MethodCall, result: MethodChannel.Result) {
        try {
            when (call.method) {
                "load" -> result.success(Store.load(this)?.toMap())
                "save" -> {
                    val url = call.argument<String>("url")
                    val token = call.argument<String>("token")
                    if (url == null || token == null) return result.error("args", "url and token are required", null)
                    Store.save(this, Pairing(url, token, call.argument("pin"), call.argument("deviceId")))
                    if (Store.backgroundEnabled(this)) NotifyService.reconnect(this)
                    result.success(null)
                }
                "clear" -> {
                    NotifyService.stop(this)
                    Store.clear(this)
                    androidx.core.app.NotificationManagerCompat.from(this).cancelAll()
                    result.success(null)
                }
                "deviceName" -> result.success(deviceName())
                "backgroundState" -> result.success(
                    mapOf(
                        "enabled" to Store.backgroundEnabled(this),
                        "state" to NotifyService.state,
                        "error" to NotifyService.error,
                        "heartbeat" to Store.heartbeat(this),
                        "batteryOptimized" to batteryOptimized(),
                    ),
                )
                "setBackground" -> {
                    val enabled = call.argument<Boolean>("enabled") ?: false
                    val heartbeat = call.argument<Int>("heartbeat")
                    val changed = heartbeat != null && heartbeat != Store.heartbeat(this)
                    heartbeat?.let { Store.setHeartbeat(this, it) }
                    Store.setBackgroundEnabled(this, enabled)
                    when {
                        !enabled -> NotifyService.stop(this)
                        changed -> NotifyService.reconnect(this)
                        else -> NotifyService.start(this)
                    }
                    result.success(null)
                }
                "setWhileOpen" -> {
                    Store.setWhileOpen(this, call.arguments as? Boolean ?: false)
                    result.success(null)
                }
                "requestBatteryExemption" -> {
                    requestBatteryExemption()
                    result.success(null)
                }
                "version" -> {
                    val info = packageManager.getPackageInfo(packageName, 0)
                    result.success(mapOf("code" to androidx.core.content.pm.PackageInfoCompat.getLongVersionCode(info).toInt(), "name" to info.versionName))
                }
                "mayInstall" -> result.success(Updater.allowed(this))
                // True: it is on its way. False: Android's switch for it was opened.
                "installUpdate" -> {
                    val sha256 = call.arguments as? String
                    val pairing = Store.load(this)
                    if (sha256 == null || pairing == null) return result.error("args", "not paired", null)
                    val allowed = Updater.allowed(this)
                    if (allowed) Updater.start(this, pairing, sha256) else Updater.askPermission(this)
                    result.success(allowed)
                }
                "takeOpen" -> {
                    result.success(pendingOpen)
                    pendingOpen = null
                }
                "takeLink" -> {
                    result.success(pendingLink)
                    pendingLink = null
                }
                else -> result.notImplemented()
            }
        } catch (e: Exception) {
            result.error("native", e.message, null)
        }
    }

    private fun deviceName(): String {
        val name = try {
            Settings.Global.getString(contentResolver, Settings.Global.DEVICE_NAME)
        } catch (_: Exception) {
            null
        }
        if (!name.isNullOrBlank()) return name
        val maker = Build.MANUFACTURER.replaceFirstChar { it.uppercase() }
        return if (Build.MODEL.startsWith(Build.MANUFACTURER, ignoreCase = true)) Build.MODEL else "$maker ${Build.MODEL}"
    }

    private fun batteryOptimized(): Boolean {
        val pm = getSystemService(POWER_SERVICE) as PowerManager
        return !pm.isIgnoringBatteryOptimizations(packageName)
    }

    private fun requestBatteryExemption() {
        try {
            // Vicar is not on the Play Store, so asking directly is fine.
            @Suppress("BatteryLife")
            startActivity(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:$packageName")))
        } catch (_: Exception) {
            startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
        }
    }
}
