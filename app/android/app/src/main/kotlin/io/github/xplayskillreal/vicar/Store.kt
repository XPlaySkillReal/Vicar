package io.github.xplayskillreal.vicar

import android.content.Context
import android.content.SharedPreferences
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** Where this phone is paired, and the background connection's settings. */
data class Pairing(val url: String, val token: String, val pin: String?, val deviceId: String?) {
    fun toMap(): Map<String, Any?> = mapOf("url" to url, "token" to token, "pin" to pin, "deviceId" to deviceId)
}

/**
 * The app's few settings. The token is stored encrypted with an AES key that
 * lives in the Android Keystore and never leaves it, so a copy of the app's
 * files (a backup, say) does not contain a usable token.
 */
object Store {
    private const val PREFS = "vicar"
    private const val KEY_ALIAS = "vicar.token"
    const val DEFAULT_HEARTBEAT = 240

    private fun prefs(ctx: Context): SharedPreferences = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    fun load(ctx: Context): Pairing? {
        val p = prefs(ctx)
        val url = p.getString("url", null) ?: return null
        val sealed = p.getString("token", null) ?: return null
        val token = try {
            open(sealed)
        } catch (e: Exception) {
            return null // the key is gone (app data restored elsewhere): pair again
        }
        return Pairing(url, token, p.getString("pin", null), p.getString("deviceId", null))
    }

    fun save(ctx: Context, pairing: Pairing) {
        prefs(ctx).edit()
            .putString("url", pairing.url)
            .putString("token", seal(pairing.token))
            .putString("pin", pairing.pin)
            .putString("deviceId", pairing.deviceId)
            .putLong("lastEventId", 0)
            .apply()
    }

    fun clear(ctx: Context) {
        prefs(ctx).edit().clear().apply()
        try {
            KeyStore.getInstance("AndroidKeyStore").apply { load(null) }.deleteEntry(KEY_ALIAS)
        } catch (_: Exception) {
        }
    }

    fun backgroundEnabled(ctx: Context) = prefs(ctx).getBoolean("background", false)
    fun setBackgroundEnabled(ctx: Context, value: Boolean) = prefs(ctx).edit().putBoolean("background", value).apply()

    fun heartbeat(ctx: Context) = prefs(ctx).getInt("heartbeat", DEFAULT_HEARTBEAT)
    fun setHeartbeat(ctx: Context, seconds: Int) = prefs(ctx).edit().putInt("heartbeat", seconds.coerceIn(30, 900)).apply()

    fun whileOpen(ctx: Context) = prefs(ctx).getBoolean("whileOpen", false)
    fun setWhileOpen(ctx: Context, value: Boolean) = prefs(ctx).edit().putBoolean("whileOpen", value).apply()

    fun lastEventId(ctx: Context) = prefs(ctx).getLong("lastEventId", 0)
    fun setLastEventId(ctx: Context, id: Long) = prefs(ctx).edit().putLong("lastEventId", id).apply()

    private fun key(): SecretKey {
        val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (ks.getKey(KEY_ALIAS, null) as? SecretKey)?.let { return it }
        val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        gen.init(
            KeyGenParameterSpec.Builder(KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build(),
        )
        return gen.generateKey()
    }

    private fun seal(text: String): String {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key())
        val out = cipher.iv + cipher.doFinal(text.toByteArray(Charsets.UTF_8))
        return Base64.encodeToString(out, Base64.NO_WRAP)
    }

    private fun open(sealed: String): String {
        val raw = Base64.decode(sealed, Base64.NO_WRAP)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, raw, 0, 12))
        return String(cipher.doFinal(raw, 12, raw.size - 12), Charsets.UTF_8)
    }
}
