package ai.multica.taskpush

import android.content.Context
import android.content.pm.PackageManager
import java.io.IOException
import java.util.concurrent.TimeUnit
import okhttp3.Authenticator
import okhttp3.Call
import okhttp3.Callback
import okhttp3.CookieJar
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import org.json.JSONObject

/** A dedicated, cookie-free transport scoped to immutable APK metadata. */
internal class RelayTransport(
  private val config: Config,
  builder: OkHttpClient.Builder = OkHttpClient.Builder(),
  previewConnectTimeoutMs: Long = PREVIEW_CONNECT_TIMEOUT_MS,
  previewReadTimeoutMs: Long = PREVIEW_READ_TIMEOUT_MS,
  previewCallTimeoutMs: Long = PREVIEW_CALL_TIMEOUT_MS,
) {
  companion object {
    internal const val PREVIEW_CONNECT_TIMEOUT_MS = 4_000L
    internal const val PREVIEW_READ_TIMEOUT_MS = 6_000L
    internal const val PREVIEW_CALL_TIMEOUT_MS = 8_000L
  }
  internal data class Config(val relay: String, val upstream: String) {
    companion object {
      const val RELAY_KEY = "ai.multica.taskpush.RELAY_ORIGIN"
      const val UPSTREAM_KEY = "ai.multica.taskpush.UPSTREAM_ORIGIN"

      fun fromContext(context: Context): Config {
        val info = context.packageManager.getApplicationInfo(context.packageName, PackageManager.GET_META_DATA)
        return Config(info.metaData?.getString(RELAY_KEY) ?: "", info.metaData?.getString(UPSTREAM_KEY) ?: "")
      }
    }
  }

  internal data class Reply(val status: Int, val body: String)
  private val client = builder
    .followRedirects(false).followSslRedirects(false)
    .retryOnConnectionFailure(false)
    .cookieJar(CookieJar.NO_COOKIES)
    .authenticator(Authenticator.NONE).proxyAuthenticator(Authenticator.NONE)
    .cache(null)
    .callTimeout(15, TimeUnit.SECONDS)
    .connectTimeout(10, TimeUnit.SECONDS)
    .readTimeout(15, TimeUnit.SECONDS)
    .build()
  internal val previewClient = client.newBuilder()
    .callTimeout(previewCallTimeoutMs, TimeUnit.MILLISECONDS)
    .connectTimeout(previewConnectTimeoutMs, TimeUnit.MILLISECONDS)
    .readTimeout(previewReadTimeoutMs, TimeUnit.MILLISECONDS)
    .build()

  private fun origin(raw: String): HttpUrl {
    val url = requireNotNull(raw.toHttpUrlOrNull())
    require(url.isHttps && url.username.isEmpty() && url.password.isEmpty() &&
      url.encodedPath == "/" && url.query == null && url.fragment == null)
    require(raw == url.toString() || raw + "/" == url.toString())
    return url
  }

  private data class PreparedRequest(val client: OkHttpClient, val request: Request)

  private fun prepare(raw: String): PreparedRequest {
    require(raw.toByteArray(Charsets.UTF_8).size <= 32 * 1024)
    val input = JSONObject(raw)
    val relay = origin(config.relay)
    val upstream = origin(config.upstream)
    require(origin(input.getString("origin")) == relay)
    val path = input.getString("path")
    val methods = mapOf("/v1/authorize" to "POST", "/v1/config" to "GET",
      "/v1/registration" to "PUT", "/v1/resolve" to "POST", "/v1/revoke" to "POST",
      "/v1/preview" to "POST")
    val method = requireNotNull(methods[path])
    require(input.getString("method") == method)
    val anonymous = path == "/v1/revoke" || path == "/v1/preview"
    val token = input.opt("token")
    if (anonymous) {
      require(token == null || token == JSONObject.NULL)
    } else {
      require(origin(input.getString("upstream")) == upstream)
      require(token is String && token.isNotBlank() && token.length <= 8192 &&
        token.all { it.code in 33..126 })
    }
    val body = input.opt("body")
    require(if (method == "GET") body == null || body == JSONObject.NULL
      else body is String && body.toByteArray(Charsets.UTF_8).size <= 16 * 1024)
    val request = Request.Builder()
      .url(relay.newBuilder().encodedPath(path).build())
      .header("Content-Type", "application/json")
      .header("Cache-Control", "no-store")
      .apply { if (!anonymous) header("Authorization", "Bearer $token") }
      .method(method, if (body is String) body.toRequestBody("application/json".toMediaType()) else null)
      .build()
    return PreparedRequest(if (path == "/v1/preview") previewClient else client, request)
  }

  private fun read(response: Response): Reply {
    response.use {
      val output = java.io.ByteArrayOutputStream()
      response.body?.byteStream()?.use { stream ->
        val buffer = ByteArray(4096)
        while (true) {
          val count = stream.read(buffer)
          if (count < 0) break
          require(output.size() + count <= 64 * 1024)
          output.write(buffer, 0, count)
        }
      }
      return Reply(response.code, output.toString("UTF-8"))
    }
  }

  /**
   * The FCM service calls this from its worker thread. Keeping the bounded
   * preview and notification dispatch inside onMessageReceived prevents the
   * service lifecycle from ending before the callback can post the alert.
   */
  fun previewBlocking(body: String): Reply {
    val envelope = JSONObject()
      .put("origin", config.relay)
      .put("path", "/v1/preview")
      .put("method", "POST")
      .put("body", body)
      .toString()
    return requestBlocking(envelope)
  }

  private fun requestBlocking(raw: String): Reply {
    val prepared = prepare(raw)
    return read(prepared.client.newCall(prepared.request).execute())
  }

  fun request(raw: String, success: (Reply) -> Unit, failure: () -> Unit) {
    val prepared = prepare(raw)
    prepared.client.newCall(prepared.request).enqueue(object : Callback {
      override fun onFailure(call: Call, e: IOException) { failure() }
      override fun onResponse(call: Call, response: Response) {
        val reply = try { read(response) } catch (_: Exception) { failure(); return }
        success(reply)
      }
    })
  }
}
