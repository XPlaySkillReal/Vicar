package io.github.xplayskillreal.vicar

import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import java.io.IOException
import java.security.MessageDigest

/**
 * Installs the newer app Vicar hands out (lib/update.dart decides when).
 * It comes over the same pinned connection as everything else, must have the
 * checksum Vicar named, and Android itself only accepts it as an update when it
 * is signed with the key of the installed app.
 */
object Updater {
    private val main = Handler(Looper.getMainLooper())

    @Volatile private var running = false

    /** Told on the main thread: percent downloaded; or why it failed ("" when you declined). */
    var onProgress: ((Int) -> Unit)? = null
    var onFailed: ((String) -> Unit)? = null

    /** Android lets Vicar install apps (a switch the user sets once). */
    fun allowed(ctx: Context) = Build.VERSION.SDK_INT < 26 || ctx.packageManager.canRequestPackageInstalls()

    fun askPermission(ctx: Context) {
        if (Build.VERSION.SDK_INT < 26) return
        ctx.startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${ctx.packageName}")).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    }

    fun start(ctx: Context, pairing: Pairing, sha256: String) {
        if (running) return
        running = true
        val app = ctx.applicationContext
        Thread {
            try {
                install(app, pairing, sha256)
            } catch (e: Exception) {
                failed(e.message ?: e.javaClass.simpleName)
            }
        }.start()
    }

    fun failed(message: String) {
        running = false
        main.post { onFailed?.invoke(message) }
    }

    private fun install(ctx: Context, pairing: Pairing, sha256: String) {
        val installer = ctx.packageManager.packageInstaller
        // What an earlier try left behind.
        installer.mySessions.forEach { runCatching { installer.abandonSession(it.sessionId) } }
        val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL)
        params.setAppPackageName(ctx.packageName)
        // An app that updates itself need not ask again (Android may still do so).
        if (Build.VERSION.SDK_INT >= 31) params.setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED)
        val id = installer.createSession(params)
        try {
            installer.openSession(id).use { session ->
                download(pairing, session, sha256)
                val flags = PendingIntent.FLAG_UPDATE_CURRENT or if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0
                val done = PendingIntent.getBroadcast(ctx, id, Intent(ctx, UpdateReceiver::class.java), flags)
                session.commit(done.intentSender)
            }
        } catch (e: Exception) {
            runCatching { installer.abandonSession(id) }
            throw e
        }
    }

    private fun download(pairing: Pairing, session: PackageInstaller.Session, sha256: String) {
        val conn = Net.open(pairing, "/api/app/android.apk")
        try {
            conn.readTimeout = 30_000
            if (conn.responseCode != 200) throw IOException("HTTP ${conn.responseCode}")
            val size = conn.contentLength.toLong()
            val digest = MessageDigest.getInstance("SHA-256")
            var percent = -1
            var done = 0L
            session.openWrite("vicar.apk", 0, size).use { out ->
                conn.inputStream.use { input ->
                    val buffer = ByteArray(64 * 1024)
                    while (true) {
                        val n = input.read(buffer)
                        if (n < 0) break
                        out.write(buffer, 0, n)
                        digest.update(buffer, 0, n)
                        done += n
                        val now = if (size > 0) (done * 100 / size).toInt() else 0
                        if (now != percent) {
                            percent = now
                            main.post { onProgress?.invoke(now) }
                        }
                    }
                }
                session.fsync(out)
            }
            val got = digest.digest().joinToString("") { "%02x".format(it) }
            if (got != sha256) throw IOException("checksum")
        } finally {
            conn.disconnect()
        }
    }

    /** What Android says about the installation; after a success this process is gone. */
    class UpdateReceiver : BroadcastReceiver() {
        override fun onReceive(ctx: Context, intent: Intent) {
            when (val status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)) {
                PackageInstaller.STATUS_SUCCESS -> running = false
                PackageInstaller.STATUS_PENDING_USER_ACTION -> {
                    @Suppress("DEPRECATION")
                    val confirm = intent.getParcelableExtra<Intent>(Intent.EXTRA_INTENT) ?: return failed("Android $status")
                    try {
                        ctx.startActivity(confirm.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                    } catch (e: Exception) {
                        failed(e.message ?: "Android $status")
                    }
                }
                PackageInstaller.STATUS_FAILURE_ABORTED -> failed("")
                else -> failed(intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE) ?: "Android $status")
            }
        }
    }
}
