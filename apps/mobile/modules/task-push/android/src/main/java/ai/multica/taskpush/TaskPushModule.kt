package ai.multica.taskpush

import android.content.Intent
import android.os.Build
import android.provider.Settings
import com.google.android.gms.common.ConnectionResult
import com.google.android.gms.common.GoogleApiAvailabilityLight
import com.google.firebase.FirebaseApp
import com.google.firebase.messaging.FirebaseMessaging
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import org.json.JSONObject

class TaskPushModule : Module() {
  companion object { internal var registrationChanged: (() -> Unit)? = null }
  private val context get() = requireNotNull(appContext.reactContext)
  private val relayTransport by lazy { RelayTransport(RelayTransport.Config.fromContext(context)) }

  override fun definition() = ModuleDefinition {
    Name("TaskPush")
    Events("registrationChanged", "tap")
    OnCreate { registrationChanged = { sendEvent("registrationChanged", emptyMap<String, String>()) } }
    OnDestroy { registrationChanged = null }
    OnNewIntent { intent -> captureTap(intent) }

    AsyncFunction("relayRequest") { raw: String, promise: Promise ->
      try {
        relayTransport.request(raw, { reply ->
          promise.resolve(JSONObject().put("status", reply.status).put("body", reply.body).toString())
        }, { promise.reject("RELAY_NETWORK", "Relay request failed", null) })
      } catch (_: Exception) {
        promise.reject("RELAY_POLICY", "Relay request rejected", null)
      }
    }
    Function("status") {
      TaskMessagingService.channel(context)
      val app = FirebaseApp.getApps(context).firstOrNull { it.name == FirebaseApp.DEFAULT_APP_NAME }
      mapOf(
        "configured" to (app != null),
        "project_id" to (app?.options?.projectId ?: ""),
        "package_name" to context.packageName,
        "google_services" to (GoogleApiAvailabilityLight.getInstance().isGooglePlayServicesAvailable(context) == ConnectionResult.SUCCESS),
        "permission" to TaskMessagingService.manager(context).areNotificationsEnabled(),
        "channel" to TaskMessagingService.allowed(context),
        "enabled" to PushState.read(context).optBoolean("enabled")
      )
    }
    Function("enable") {
      synchronized(PushState) {
        val s = PushState.read(context).put("enabled", true)
        PushState.write(context, s)
      }
    }
    Function("disable") {
      PushState.disable(context)
      if (FirebaseApp.getApps(context).any { it.name == FirebaseApp.DEFAULT_APP_NAME }) {
        FirebaseMessaging.getInstance().isAutoInitEnabled = false
      }
    }
    Function("retire") {
      PushState.retire(context)
      if (FirebaseApp.getApps(context).any { it.name == FirebaseApp.DEFAULT_APP_NAME }) {
        FirebaseMessaging.getInstance().isAutoInitEnabled = false
      }
    }
    Function("revocations") {
      PushState.read(context).optJSONArray("revocations")?.toString() ?: "[]"
    }
    Function("ackRevoke") { api: String, generation: Long ->
      synchronized(PushState) {
        val s = PushState.read(context)
        val pending = s.optJSONArray("revocations") ?: org.json.JSONArray()
        val keep = org.json.JSONArray()
        for (i in 0 until pending.length()) {
          val item = pending.getJSONObject(i)
          if (item.optString("api_url") != api || item.getLong("generation") != generation) keep.put(item)
        }
        s.put("revocations", keep)
        PushState.write(context, s)
      }
    }
    Function("peekTap") {
      appContext.currentActivity?.intent?.let { captureTap(it, false) }
      PushState.peekTap(context)
    }
    Function("ackTap") { raw: String -> PushState.ackTap(context, raw) }
    Function("openSettings") {
      val intent = if (Build.VERSION.SDK_INT >= 26) {
        Intent(Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
          .putExtra(Settings.EXTRA_CHANNEL_ID, TaskMessagingService.CHANNEL)
      } else Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, android.net.Uri.parse("package:${context.packageName}"))
      intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      context.startActivity(intent)
    }
    AsyncFunction("prepare") { user: String, backend: String, api: String, revokeTicket: String, promise: Promise ->
      val at = PushState.read(context).getLong("generation")
      FirebaseMessaging.getInstance().isAutoInitEnabled = true
      FirebaseMessaging.getInstance().token.addOnCompleteListener { task ->
        synchronized(PushState) {
          if (at != PushState.read(context).getLong("generation")) {
            promise.reject("STALE_BINDING", "Session changed", null)
          } else if (!task.isSuccessful) {
            promise.reject("FCM_UNAVAILABLE", "FCM registration unavailable", null)
          } else {
            PushState.rotateToken(context, task.result)
            val s = PushState.binding(context, user, backend, api)
            s.put("revocation_ticket", revokeTicket)
            PushState.write(context, s)
            val app = FirebaseApp.getInstance()
            val registration = JSONObject().put("installation_id", s.getString("installation_id"))
              .put("secret", s.getString("secret")).put("generation", s.getLong("generation"))
              .put("binding_id", s.getString("binding_id")).put("token", task.result)
              .put("project_id", app.options.projectId).put("backend_id", backend).put("package_name", context.packageName)
            promise.resolve(registration.toString())
          }
        }
      }
    }
  }

  private fun captureTap(intent: Intent, emit: Boolean = true) {
    val raw = intent.getStringExtra(TaskMessagingService.TAP) ?: return
    intent.removeExtra(TaskMessagingService.TAP)
    try {
      val obj = JSONObject(raw)
      val data = obj.keys().asSequence().associateWith { obj.getString(it) }
      synchronized(PushState) {
        if (!PushState.accept(context, data, false)) return
        PushState.write(context, PushState.read(context).put("tap", raw))
      }
      if (emit) sendEvent("tap", emptyMap<String, String>())
    } catch (_: Exception) { /* Untrusted or expired intents do not navigate. */ }
  }
}
