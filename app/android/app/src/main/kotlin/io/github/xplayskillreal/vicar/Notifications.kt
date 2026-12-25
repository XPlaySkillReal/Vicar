package io.github.xplayskillreal.vicar

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import org.json.JSONObject

/** Vicar's notifications: one per thing (its key), replaced and removed as Vicar says. */
object Notifications {
    const val CH_ATTENTION = "attention"
    const val CH_DONE = "done"
    const val CH_CONNECTION = "connection"
    const val ONGOING_ID = 1
    private const val EVENT_ID = 2
    private const val BRASS = 0xFFD9A54A.toInt()

    fun channels(ctx: Context) {
        if (Build.VERSION.SDK_INT < 26) return
        val nm = ctx.getSystemService(NotificationManager::class.java)
        nm.createNotificationChannels(
            listOf(
                NotificationChannel(CH_ATTENTION, ctx.getString(R.string.channel_attention), NotificationManager.IMPORTANCE_HIGH).apply {
                    description = ctx.getString(R.string.channel_attention_text)
                },
                NotificationChannel(CH_DONE, ctx.getString(R.string.channel_done), NotificationManager.IMPORTANCE_DEFAULT).apply {
                    description = ctx.getString(R.string.channel_done_text)
                },
                NotificationChannel(CH_CONNECTION, ctx.getString(R.string.channel_connection), NotificationManager.IMPORTANCE_MIN).apply {
                    description = ctx.getString(R.string.channel_connection_text)
                    setShowBadge(false)
                },
            ),
        )
    }

    /** Opens the app, at a Vicar view ("#/s/…") if given. */
    fun openApp(ctx: Context, view: String?, requestCode: Int): PendingIntent {
        val intent = Intent(ctx, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        if (view != null) intent.putExtra(MainActivity.EXTRA_OPEN, view)
        return PendingIntent.getActivity(ctx, requestCode, intent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
    }

    /** Questions that arrived while the app was on screen, by key. */
    private val later = LinkedHashMap<String, JSONObject>()

    /** The app was left: tell what is still open. */
    fun showLater(ctx: Context) {
        val open = synchronized(later) { later.values.toList().also { later.clear() } }
        for (ev in open) show(ctx, ev)
    }

    /** A `notify` event from Vicar. */
    fun show(ctx: Context, ev: JSONObject) {
        val key = ev.optString("key").ifEmpty { return }
        val kind = ev.optString("kind")
        if (MainActivity.inFront && !Store.whileOpen(ctx) && kind != "test") {
            // What still waits for an answer comes up once the app is left.
            if (kind == "attention") synchronized(later) { later[key] = ev }
            return
        }
        val nm = NotificationManagerCompat.from(ctx)
        if (!nm.areNotificationsEnabled()) return
        val attention = kind == "attention"
        val session = ev.optString("session").takeIf { it.isNotEmpty() && !ev.isNull("session") }
        val view = if (session != null) "#/s/" + Uri.encode(session) else "#/"
        val title = ev.optString("title", "Vicar")
        val body = ev.optString("body")
        val b = NotificationCompat.Builder(ctx, if (attention) CH_ATTENTION else CH_DONE)
            .setSmallIcon(R.drawable.ic_notification)
            .setColor(BRASS)
            .setContentTitle(title)
            .setContentText(body.lineSequence().firstOrNull { it.isNotBlank() } ?: "")
            .setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .setContentIntent(openApp(ctx, view, key.hashCode()))
            .setAutoCancel(true)
            // A question whose text changes is updated in place without buzzing again;
            // anything else under the same key (a repeating reminder) is news.
            .setOnlyAlertOnce(attention)
            .setWhen(ev.optLong("ts", System.currentTimeMillis()))
            .setShowWhen(true)
            .setPriority(if (attention) NotificationCompat.PRIORITY_HIGH else NotificationCompat.PRIORITY_DEFAULT)
            .setCategory(if (attention) NotificationCompat.CATEGORY_MESSAGE else NotificationCompat.CATEGORY_STATUS)
        val actions = ev.optJSONArray("actions")
        if (actions != null) {
            for (i in 0 until minOf(actions.length(), 3)) {
                val action = actions.optJSONObject(i) ?: continue
                val intent = Intent(ctx, ActionReceiver::class.java)
                    .setAction(ActionReceiver.ACTION)
                    .putExtra(ActionReceiver.EXTRA_KEY, key)
                    .putExtra(ActionReceiver.EXTRA_TITLE, title)
                    .putExtra(ActionReceiver.EXTRA_VIEW, view)
                    .putExtra(ActionReceiver.EXTRA_ACTION, action.toString())
                val pi = PendingIntent.getBroadcast(ctx, (key + i).hashCode(), intent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
                // Not from a locked screen: whoever holds the phone could answer an agent.
                b.addAction(NotificationCompat.Action.Builder(0, action.optString("label"), pi).setAuthenticationRequired(true).build())
            }
        }
        try {
            nm.notify(key, EVENT_ID, b.build())
        } catch (_: SecurityException) {
            // Notifications were turned off in the meantime.
        }
    }

    fun cancel(ctx: Context, key: String) {
        synchronized(later) { later.remove(key) }
        NotificationManagerCompat.from(ctx).cancel(key, EVENT_ID)
    }

    /** After a reconnect: questions no longer open in Vicar go away here too. */
    fun keepOnly(ctx: Context, open: Set<String>) {
        synchronized(later) { later.keys.retainAll(open) }
        if (Build.VERSION.SDK_INT < 23) return
        val nm = ctx.getSystemService(NotificationManager::class.java)
        for (n in nm.activeNotifications) {
            val tag = n.tag ?: continue
            // Questions (q:) and confirmations (c:) are what can be "open".
            val attention = tag.startsWith("q:") || tag.startsWith("c:")
            if (n.id == EVENT_ID && attention && tag !in open) nm.cancel(tag, EVENT_ID)
        }
    }

    /** An answer from a notification button did not get through. */
    fun failed(ctx: Context, key: String, title: String, view: String?, message: String) {
        val b = NotificationCompat.Builder(ctx, CH_ATTENTION)
            .setSmallIcon(R.drawable.ic_notification)
            .setColor(BRASS)
            .setContentTitle(title)
            .setContentText(ctx.getString(R.string.answer_failed, message))
            .setStyle(NotificationCompat.BigTextStyle().bigText(ctx.getString(R.string.answer_failed, message)))
            .setContentIntent(openApp(ctx, view, key.hashCode()))
            .setAutoCancel(true)
            .setOnlyAlertOnce(true)
        try {
            NotificationManagerCompat.from(ctx).notify(key, EVENT_ID, b.build())
        } catch (_: SecurityException) {
        }
    }

    /** The phone was unpaired in Vicar. */
    fun unpaired(ctx: Context) {
        val b = NotificationCompat.Builder(ctx, CH_DONE)
            .setSmallIcon(R.drawable.ic_notification)
            .setColor(BRASS)
            .setContentTitle(ctx.getString(R.string.unpaired_title))
            .setContentText(ctx.getString(R.string.unpaired_text))
            .setContentIntent(openApp(ctx, null, 0))
            .setAutoCancel(true)
        try {
            NotificationManagerCompat.from(ctx).notify("unpaired", EVENT_ID, b.build())
        } catch (_: SecurityException) {
        }
    }
}
