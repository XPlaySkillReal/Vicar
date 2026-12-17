package io.github.xplayskillreal.vicar

import org.json.JSONObject
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.security.KeyStore
import java.security.MessageDigest
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import javax.net.ssl.HostnameVerifier
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLSocketFactory
import javax.net.ssl.TrustManagerFactory
import javax.net.ssl.X509TrustManager

/**
 * Connections to Vicar. Certificates the phone trusts are accepted as usual;
 * Vicar's self-signed one only if it is the one pinned at pairing (its
 * SHA-256, as Vicar shows it). Then the host name is not checked either: the
 * phone may reach Vicar at an address the certificate does not list (a VPN).
 */
object Net {
    fun sha256(bytes: ByteArray): String =
        MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

    private val system: X509TrustManager by lazy {
        val tmf = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm())
        tmf.init(null as KeyStore?)
        tmf.trustManagers.filterIsInstance<X509TrustManager>().first()
    }

    private val factories = HashMap<String, SSLSocketFactory>()

    private fun socketFactory(pin: String): SSLSocketFactory = synchronized(factories) {
        factories.getOrPut(pin) {
            val tm = object : X509TrustManager {
                override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String) =
                    system.checkClientTrusted(chain, authType)

                override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String) {
                    try {
                        system.checkServerTrusted(chain, authType)
                    } catch (e: CertificateException) {
                        if (chain.isEmpty() || sha256(chain[0].encoded) != pin) throw e
                    }
                }

                override fun getAcceptedIssuers(): Array<X509Certificate> = system.acceptedIssuers
            }
            SSLContext.getInstance("TLS").apply { init(null, arrayOf(tm), null) }.socketFactory
        }
    }

    private fun hostnameVerifier(pin: String) = HostnameVerifier { host, session ->
        HttpsURLConnection.getDefaultHostnameVerifier().verify(host, session) ||
            try {
                sha256(session.peerCertificates[0].encoded) == pin
            } catch (_: Exception) {
                false
            }
    }

    fun open(pairing: Pairing, path: String): HttpURLConnection {
        val conn = URL(pairing.url.trimEnd('/') + path).openConnection() as HttpURLConnection
        val pin = pairing.pin
        if (conn is HttpsURLConnection && pin != null) {
            conn.sslSocketFactory = socketFactory(pin)
            conn.hostnameVerifier = hostnameVerifier(pin)
        }
        conn.instanceFollowRedirects = false
        conn.useCaches = false
        conn.connectTimeout = 15_000
        conn.setRequestProperty("Authorization", "Bearer ${pairing.token}")
        return conn
    }

    class HttpError(val status: Int, message: String) : IOException(message)

    /** POST JSON; throws HttpError with Vicar's message when it says no. */
    fun post(pairing: Pairing, path: String, body: JSONObject): JSONObject {
        val conn = open(pairing, path)
        try {
            conn.readTimeout = 20_000
            conn.requestMethod = "POST"
            conn.doOutput = true
            conn.setRequestProperty("Content-Type", "application/json")
            conn.setRequestProperty("Accept", "application/json")
            conn.outputStream.use { it.write(body.toString().toByteArray(Charsets.UTF_8)) }
            val status = conn.responseCode
            val stream = if (status >= 400) conn.errorStream else conn.inputStream
            val text = stream?.bufferedReader()?.use { it.readText() } ?: ""
            val json = try {
                JSONObject(text)
            } catch (_: Exception) {
                JSONObject()
            }
            if (status >= 400) throw HttpError(status, json.optString("error").ifEmpty { "HTTP $status" })
            return json
        } finally {
            conn.disconnect()
        }
    }
}
