package io.github.xplayskillreal.vicar

import android.app.Notification
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.Network
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import org.json.JSONObject
import java.io.BufferedReader
import java.io.IOException
import java.io.InputStreamReader
import java.net.HttpURLConnection
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import javax.net.ssl.SSLException

/**
 * The background connection: one quiet HTTP response from Vicar that carries
 * only notifications (server-sent events). Between events nothing travels, so
 * the radio sleeps; Vicar sends a comment line every few minutes (the
 * heartbeat the user picked) so a connection that died silently is noticed.
 * After a drop it waits for the network, backing off up to five minutes, and
 * asks for what it missed. No wake locks: incoming data wakes the phone.
 */
class NotifyService : Service() {
    companion object {
        private const val ACTION_RECONNECT = "reconnect"

        @Volatile var state = "stopped"
            private set
        @Volatile var error: String? = null
            private set

        fun start(ctx: Context) {
            ContextCompat.startForegroundService(ctx, Intent(ctx, NotifyService::class.java))
        }

        /** Start, or reconnect with new settings. */
        fun reconnect(ctx: Context) {
            ContextCompat.startForegroundService(ctx, Intent(ctx, NotifyService::class.java).setAction(ACTION_RECONNECT))
        }

        fun stop(ctx: Context) {
            ctx.stopService(Intent(ctx, NotifyService::class.java))
        }
    }

    private class Unpaired : Exception()

    @Volatile private var running = false
    @Volatile private var conn: HttpURLConnection? = null
    @Volatile private var connNetwork: Network? = null
    private var worker: Thread? = null
    private val signal = Object()
    private var woken = false
    private var netCallback: ConnectivityManager.NetworkCallback? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        Notifications.channels(this)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        goForeground()
        if (Store.load(this) == null || !Store.backgroundEnabled(this)) {
            stopSelf()
            return START_NOT_STICKY
        }
        if (intent?.action == ACTION_RECONNECT) dropConnection()
        if (worker == null) {
            running = true
            watchNetwork()
            worker = Thread(::loop, "vicar-notify").apply {
                isDaemon = true
                start()
            }
        }
        return START_STICKY
    }

    override fun onDestroy() {
        running = false
        dropConnection()
        worker?.interrupt()
        worker = null
        netCallback?.let { (getSystemService(CONNECTIVITY_SERVICE) as ConnectivityManager).unregisterNetworkCallback(it) }
        netCallback = null
        state = "stopped"
        super.onDestroy()
    }

    private fun goForeground() {
        val type = if (Build.VERSION.SDK_INT >= 34) ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE else 0
        ServiceCompat.startForeground(this, Notifications.ONGOING_ID, ongoing(), type)
    }

    private fun ongoing(): Notification {
        val text = when (state) {
            "connected" -> getString(R.string.ongoing_connected)
            "connecting" -> getString(R.string.ongoing_connecting)
            else -> getString(R.string.ongoing_waiting)
        }
        return NotificationCompat.Builder(this, Notifications.CH_CONNECTION)
            .setSmallIcon(R.drawable.ic_notification)
            .setColor(0xFFD9A54A.toInt())
            .setContentTitle(text)
            .setContentIntent(Notifications.openApp(this, null, 1))
            .setOngoing(true)
            .setShowWhen(false)
            .setPriority(NotificationCompat.PRIORITY_MIN)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_DEFERRED)
            .build()
    }

    private fun setState(next: String, err: String? = error) {
        val changed = next != state
        state = next
        error = err
        if (changed && running) {
            try {
                androidx.core.app.NotificationManagerCompat.from(this).notify(Notifications.ONGOING_ID, ongoing())
            } catch (_: SecurityException) {
            }
        }
    }

    private fun loop() {
        var backoff = 5_000L
        while (running) {
            val pairing = Store.load(this) ?: break
            setState("connecting")
            var connected = false
            try {
                connected = stream(pairing)
            } catch (_: Unpaired) {
                unpaired()
                return
            } catch (e: Exception) {
                if (!running) break
                error = describe(e)
            }
            if (!running) break
            if (connected) backoff = 5_000L
            setState("waiting")
            pause(backoff)
            backoff = minOf(backoff * 2, 300_000L)
        }
    }

    /** Read the event stream until it ends; true if it got as far as Vicar's hello. */
    private fun stream(pairing: Pairing): Boolean {
        val heartbeat = Store.heartbeat(this)
        val since = Store.lastEventId(this)
        val c = Net.open(pairing, "/api/notify/stream?since=$since&heartbeat=$heartbeat")
        conn = c
        connNetwork = (getSystemService(CONNECTIVITY_SERVICE) as ConnectivityManager).activeNetwork
        var gotHello = false
        try {
            // Two missed heartbeats and a bit: the connection is dead.
            c.readTimeout = (heartbeat * 2 + 30) * 1000
            c.setRequestProperty("Accept", "text/event-stream")
            val status = c.responseCode
            if (status == 401) throw Unpaired()
            if (status != 200) throw Net.HttpError(status, "HTTP $status")
            BufferedReader(InputStreamReader(c.inputStream, Charsets.UTF_8)).use { reader ->
                var event = "message"
                var id: Long? = null
                val data = StringBuilder()
                while (running) {
                    val line = reader.readLine() ?: break
                    if (line.isEmpty()) {
                        if (data.isNotEmpty()) {
                            if (event == "hello") {
                                gotHello = true
                                setState("connected", null)
                            }
                            handle(event, data.toString())
                        }
                        id?.let { Store.setLastEventId(this, it) }
                        event = "message"
                        id = null
                        data.setLength(0)
                        continue
                    }
                    if (line.startsWith(":")) continue // heartbeat
                    val colon = line.indexOf(':')
                    val field = if (colon < 0) line else line.substring(0, colon)
                    val value = if (colon < 0) "" else line.substring(colon + 1).removePrefix(" ")
                    when (field) {
                        "event" -> event = value
                        "id" -> id = value.toLongOrNull()
                        "data" -> {
                            if (data.isNotEmpty()) data.append('\n')
                            data.append(value)
                        }
                    }
                }
            }
        } finally {
            conn = null
            c.disconnect()
        }
        return gotHello
    }

    private fun handle(event: String, data: String) {
        val ev = try {
            JSONObject(data)
        } catch (_: Exception) {
            return
        }
        when (event) {
            "hello" -> {
                deviceSettings(ev.optJSONObject("device"))
                val open = ev.optJSONArray("open")
                val keys = HashSet<String>()
                if (open != null) for (i in 0 until open.length()) keys.add(open.optString(i))
                Notifications.keepOnly(this, keys)
            }
            "device" -> deviceSettings(ev.optJSONObject("device"))
            "notify" -> Notifications.show(this, ev)
            "clear" -> Notifications.cancel(this, ev.optString("key"))
        }
    }

    private fun deviceSettings(device: JSONObject?) {
        val notify = device?.optJSONObject("notify") ?: return
        Store.setWhileOpen(this, notify.optBoolean("whileOpen", false))
    }

    private fun unpaired() {
        Store.setBackgroundEnabled(this, false)
        Notifications.unpaired(this)
        state = "stopped"
        stopSelf()
    }

    private fun pause(ms: Long) {
        synchronized(signal) {
            if (!woken) {
                try {
                    signal.wait(ms)
                } catch (_: InterruptedException) {
                }
            }
            woken = false
        }
    }

    private fun wake() {
        synchronized(signal) {
            woken = true
            signal.notifyAll()
        }
    }

    private fun dropConnection() {
        val c = conn
        if (c != null) Thread { c.disconnect() }.start() // disconnect() may block; not on the main thread
        wake()
    }

    /** A network came (back): retry at once instead of waiting out the backoff. */
    private fun watchNetwork() {
        val cm = getSystemService(CONNECTIVITY_SERVICE) as ConnectivityManager
        val cb = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                if (state == "connected" && connNetwork != null && connNetwork != network) {
                    dropConnection() // moved to another network: the old socket is gone
                } else if (state != "connected") {
                    wake()
                }
            }
        }
        cm.registerDefaultNetworkCallback(cb)
        netCallback = cb
    }

    private fun describe(e: Exception): String = when (e) {
        is Net.HttpError -> e.message ?: "HTTP ${e.status}"
        is UnknownHostException -> getString(R.string.error_no_host)
        is SocketTimeoutException -> getString(R.string.error_timeout)
        is SSLException -> getString(R.string.error_certificate)
        is IOException -> e.message ?: e.javaClass.simpleName
        else -> e.javaClass.simpleName
    }
}
