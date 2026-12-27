package io.github.xplayskillreal.vicar

import android.app.KeyguardManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import org.json.JSONObject

/** A button on a notification: answer a question or a confirmation without opening the app. */
class ActionReceiver : BroadcastReceiver() {
    companion object {
        const val ACTION = "io.github.xplayskillreal.vicar.ANSWER"
        const val EXTRA_KEY = "key"
        const val EXTRA_TITLE = "title"
        const val EXTRA_VIEW = "view"
        const val EXTRA_ACTION = "action"
    }

    override fun onReceive(ctx: Context, intent: Intent) {
        if (intent.action != ACTION) return
        val key = intent.getStringExtra(EXTRA_KEY) ?: return
        val title = intent.getStringExtra(EXTRA_TITLE) ?: "Vicar"
        val view = intent.getStringExtra(EXTRA_VIEW)
        val action = try {
            JSONObject(intent.getStringExtra(EXTRA_ACTION) ?: return)
        } catch (_: Exception) {
            return
        }
        // Android 12 asks for the unlock itself (setAuthenticationRequired), older ones do not.
        if (Build.VERSION.SDK_INT < 31 && ctx.getSystemService(KeyguardManager::class.java)?.isDeviceLocked == true) {
            Notifications.failed(ctx, key, title, view, ctx.getString(R.string.unlock_first))
            return
        }
        val pending = goAsync()
        Thread {
            try {
                val pairing = Store.load(ctx) ?: return@Thread
                val answer = action.optJSONObject("answer")
                val confirm = action.optJSONObject("confirm")
                when {
                    answer != null -> Net.post(pairing, "/api/questions/answer", answer)
                    confirm != null -> Net.post(
                        pairing,
                        "/api/confirm/" + Uri.encode(confirm.getString("id")),
                        JSONObject().put("approve", confirm.optBoolean("approve")),
                    )
                    else -> return@Thread
                }
                Notifications.cancel(ctx, key)
            } catch (e: Exception) {
                Notifications.failed(ctx, key, title, view, e.message ?: e.javaClass.simpleName)
            } finally {
                pending.finish()
            }
        }.start()
    }
}

/** After a reboot or an app update: start listening again if it was on. */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(ctx: Context, intent: Intent) {
        if (intent.action != Intent.ACTION_BOOT_COMPLETED && intent.action != Intent.ACTION_MY_PACKAGE_REPLACED) return
        if (!Store.backgroundEnabled(ctx) || Store.load(ctx) == null) return
        try {
            NotifyService.start(ctx)
        } catch (_: Exception) {
            // Not allowed right now (rare); it starts the next time the app opens.
        }
    }
}
