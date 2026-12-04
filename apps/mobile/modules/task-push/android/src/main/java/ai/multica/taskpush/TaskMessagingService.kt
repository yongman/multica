package ai.multica.taskpush

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import android.util.Log
import androidx.annotation.VisibleForTesting
import androidx.core.app.NotificationCompat
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import org.json.JSONObject

class TaskMessagingService : FirebaseMessagingService() {
  @VisibleForTesting
  internal var relayTransportFactory: (Context) -> RelayTransport = {
    RelayTransport(RelayTransport.Config.fromContext(it))
  }
  private val relayTransport by lazy { relayTransportFactory(this) }

  override fun onNewToken(token: String) {
    PushState.rotateToken(this, token)
  }

  override fun onMessageReceived(message: RemoteMessage) {
    // Snapshot only the capability-bound request under the lock. The relay
    // round trip must not block logout, revocation, or token rotation.
    val request = synchronized(PushState) {
      if (!allowed(this)) null else PushState.previewRequest(this, message.data)
    } ?: return
    val decision = try {
      val reply = relayTransport.previewBlocking(request)
      if (reply.status !in 200..299 && reply.status != 403 && reply.status != 404) {
        logPreviewFallback("http_${reply.status}")
      }
      NotificationPreview.decide(
        reply.status, reply.body, ::statusLabel,
        { status, title -> getString(R.string.task_push_issue_format, status, title) },
        { title -> getString(R.string.task_push_chat_format, title) },
        getString(R.string.task_push_chat_fallback),
      ).also { decided ->
        if (reply.status in 200..299 && !decided.suppressed && decided.title == null) {
          logPreviewFallback("invalid_payload")
        }
      }
    } catch (e: Exception) {
      // Log only a redacted failure category; never log capability secrets,
      // delivery IDs, tokens, task titles, or comment content.
      logPreviewFallback(e.javaClass.simpleName.ifEmpty { "Exception" })
      PreviewDecision()
    }
    finishNotification(message.data, decision)
  }

  private fun logPreviewFallback(reason: String) {
    Log.w(TAG, "Preview fallback: $reason")
  }

  private fun finishNotification(data: Map<String, String>, decision: PreviewDecision) {
    // Re-check the generation after the network response, then record the
    // delivery once even when the current upstream state suppresses display.
    val accepted = synchronized(PushState) { PushState.complete(this, data) }
    if (!accepted || decision.suppressed) return

    val id = data["delivery_id"] ?: return
    val launch = packageManager.getLaunchIntentForPackage(packageName) ?: return
    launch.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
    launch.putExtra(TAP, JSONObject(data).toString())
    launch.action = "ai.multica.taskpush.$id"
    val pending = PendingIntent.getActivity(this, id.hashCode(), launch,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
    val content = NotificationPreview.content(
      decision,
      getString(R.string.task_push_title),
      getString(R.string.task_push_body),
    )
    val alert = NotificationCompat.Builder(this, CHANNEL)
      .setSmallIcon(R.drawable.ic_task_push)
      .setContentTitle(content.title)
      .setContentText(content.body)
      .setStyle(NotificationCompat.BigTextStyle().bigText(content.body))
      .setPublicVersion(NotificationCompat.Builder(this, CHANNEL)
        .setSmallIcon(R.drawable.ic_task_push)
        .setContentTitle(content.publicTitle)
        .setContentText(content.publicBody)
        .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
        .build())
      .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
      .setPriority(NotificationCompat.PRIORITY_HIGH).setAutoCancel(true)
      .setTimeoutAfter((data.getValue("expires_at").toLong() * 1000 - System.currentTimeMillis()).coerceAtLeast(1))
      .setContentIntent(pending).build()
    manager(this).notify(id, 0, alert)
  }

  private fun statusLabel(status: String): String? = when (status) {
    "backlog" -> getString(R.string.task_push_status_backlog)
    "todo" -> getString(R.string.task_push_status_todo)
    "in_progress" -> getString(R.string.task_push_status_in_progress)
    "in_review" -> getString(R.string.task_push_status_in_review)
    "blocked" -> getString(R.string.task_push_status_blocked)
    "done" -> getString(R.string.task_push_status_done)
    "cancelled" -> getString(R.string.task_push_status_cancelled)
    "unknown" -> getString(R.string.task_push_status_unknown)
    else -> null
  }

  companion object {
    internal const val TAG = "TaskMessagingService"
    const val CHANNEL = "multica_tasks_v1"
    const val TAP = "multica_task_push"
    fun manager(context: Context) = context.getSystemService(NotificationManager::class.java)
    fun channel(context: Context) {
      if (Build.VERSION.SDK_INT >= 26) manager(context).createNotificationChannel(
        NotificationChannel(CHANNEL, context.getString(R.string.task_push_channel), NotificationManager.IMPORTANCE_HIGH))
    }
    fun allowed(context: Context): Boolean {
      if (!manager(context).areNotificationsEnabled()) return false
      return Build.VERSION.SDK_INT < 26 ||
        (manager(context).getNotificationChannel(CHANNEL)?.importance ?: 0) > NotificationManager.IMPORTANCE_NONE
    }
    fun clear(context: Context) {
      for (n in manager(context).activeNotifications) {
        if (Build.VERSION.SDK_INT < 26 || n.notification.channelId == CHANNEL) manager(context).cancel(n.tag, n.id)
      }
    }
  }
}
