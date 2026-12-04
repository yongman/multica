package ai.multica.taskpush

import android.content.Context
import android.util.AtomicFile
import java.io.File
import java.security.SecureRandom
import java.util.UUID
import org.json.JSONArray
import org.json.JSONObject

// noBackupFilesDir prevents an Android backup/restore from cloning an endpoint
// capability onto another install. FCM tokens/capabilities never cross the UI.
internal object PushState {
  private fun file(context: Context) = AtomicFile(File(context.noBackupFilesDir, "task-push.json"))
  private fun capability(): JSONObject {
    val secret = ByteArray(32).also { SecureRandom().nextBytes(it) }
      .joinToString("") { "%02x".format(it) }
    return JSONObject().put("installation_id", UUID.randomUUID().toString()).put("secret", secret)
  }

  @Synchronized fun read(context: Context): JSONObject {
    val f = file(context)
    if (f.baseFile.exists()) return JSONObject(String(f.readFully(), Charsets.UTF_8))
    val state = capability().put("generation", 1L).put("enabled", false)
    write(context, state)
    return state
  }

  @Synchronized fun write(context: Context, state: JSONObject) {
    val f = file(context)
    val out = f.startWrite()
    try {
      out.write(state.toString().toByteArray(Charsets.UTF_8))
      f.finishWrite(out)
    } catch (e: Exception) {
      f.failWrite(out)
      throw e
    }
  }

  @Synchronized fun retire(context: Context) {
    val s = read(context)
    val next = s.getLong("generation") + 1
    val pending = s.optJSONArray("revocations") ?: JSONArray()
    if (s.optString("binding_id").isNotEmpty()) {
      pending.put(JSONObject().put("installation_id", s.getString("installation_id"))
        .put("secret", s.getString("secret")).put("generation", next)
        .put("revocation_ticket", s.optString("revocation_ticket"))
        .put("api_url", s.getString("api_url")))
    }
    s.put("revocations", pending).put("generation", next)
      .remove("binding_id")
    s.remove("user_id")
    s.remove("tap")
    write(context, s)
    TaskMessagingService.clear(context)
  }

  @Synchronized fun disable(context: Context) {
    retire(context)
    write(context, read(context).put("enabled", false))
  }

  @Synchronized fun rotateToken(context: Context, token: String) {
    val s = read(context)
    if (s.optString("token") == token) return
    s.put("token", token).put("generation", s.getLong("generation") + 1)
    if (s.optString("binding_id").isNotEmpty()) {
      s.put("binding_id", UUID.randomUUID().toString())
    }
    write(context, s)
    TaskPushModule.registrationChanged?.invoke()
  }

  @Synchronized fun binding(context: Context, user: String, backend: String, api: String): JSONObject {
    val s = read(context)
    if (s.optString("user_id") != user || s.optString("backend_id") != backend ||
        s.optString("api_url") != api || s.optString("binding_id").isEmpty()) {
      retire(context)
      val current = read(context)
      // An arbitrary custom backend must never learn another server's
      // revocation capability, even when both use the same Firebase project.
      val capabilities = current.optJSONObject("capabilities") ?: JSONObject()
      val scoped = capabilities.optJSONObject(api) ?: capability()
      capabilities.put(api, scoped)
      current.put("capabilities", capabilities)
        .put("installation_id", scoped.getString("installation_id"))
        .put("secret", scoped.getString("secret"))
      current.put("generation", current.getLong("generation") + 1)
        .put("binding_id", UUID.randomUUID().toString())
        .put("user_id", user).put("backend_id", backend).put("api_url", api)
      write(context, current)
      return current
    }
    return s
  }

  private fun matches(context: Context, data: Map<String, String>): Boolean {
    val s = read(context)
    return s.optBoolean("enabled") && PushGate.accepts(data, s.optString("binding_id"),
      s.optString("backend_id"), s.getLong("generation"), System.currentTimeMillis() / 1000)
  }

  @Synchronized fun accept(context: Context, data: Map<String, String>, dedupe: Boolean): Boolean {
    if (!matches(context, data)) return false
    if (!dedupe) return true
    return complete(context, data)
  }

  @Synchronized fun previewRequest(context: Context, data: Map<String, String>): String? {
    if (!matches(context, data)) return null
    return JSONObject()
      .put("delivery_id", data["delivery_id"])
      .put("installation_id", read(context).getString("installation_id"))
      .put("secret", read(context).getString("secret"))
      .put("binding_id", data["binding_id"])
      .put("generation", data["generation"]?.toLongOrNull())
      .toString()
  }

  @Synchronized fun complete(context: Context, data: Map<String, String>): Boolean {
    if (!matches(context, data)) return false
    val s = read(context)
    val seen = s.optJSONArray("seen") ?: JSONArray()
    val id = data["delivery_id"]
    for (i in 0 until seen.length()) if (seen.getString(i) == id) return false
    val bounded = JSONArray()
    for (i in maxOf(0, seen.length() - 127) until seen.length()) bounded.put(seen.getString(i))
    bounded.put(id)
    s.put("seen", bounded)
    write(context, s)
    return true
  }

  @Synchronized fun peekTap(context: Context): String {
    val raw = read(context).optString("tap")
    if (raw.isEmpty()) return ""
    try {
      val obj = JSONObject(raw)
      val data = obj.keys().asSequence().associateWith { obj.getString(it) }
      if (accept(context, data, false)) return raw
    } catch (_: Exception) { /* Invalid persisted taps are discarded. */ }
    ackTap(context, raw)
    return ""
  }

  @Synchronized fun ackTap(context: Context, raw: String) {
    val s = read(context)
    // A late acknowledgement must not remove a newer notification selection.
    if (s.optString("tap") != raw || !s.has("tap")) return
    s.remove("tap")
    write(context, s)
  }
}
