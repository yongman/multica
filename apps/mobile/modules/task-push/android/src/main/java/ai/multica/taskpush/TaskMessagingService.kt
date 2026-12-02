package ai.multica.taskpush

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import androidx.core.app.NotificationCompat
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import org.json.JSONObject

class TaskMessagingService : FirebaseMessagingService() {
  override fun onNewToken(token: String) {
    PushState.rotateToken(this, token)
  }

  override fun onMessageReceived(message: RemoteMessage) {
    // Use one lock for binding retirement and local display. A logout that
    // races this callback either suppresses the alert or clears it afterwards.
    synchronized(PushState) {
      if (!allowed(this) || !PushState.accept(this, message.data, true)) return
      val id = message.data.getValue("delivery_id")
      val launch = packageManager.getLaunchIntentForPackage(packageName) ?: return
      launch.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
      launch.putExtra(TAP, JSONObject(message.data).toString())
      launch.action = "ai.multica.taskpush.$id"
      val pending = PendingIntent.getActivity(this, id.hashCode(), launch,
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
      val alert = NotificationCompat.Builder(this, CHANNEL)
        .setSmallIcon(R.drawable.ic_task_push)
        .setContentTitle(getString(R.string.task_push_title))
        .setContentText(getString(R.string.task_push_body))
        .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
        .setPriority(NotificationCompat.PRIORITY_HIGH).setAutoCancel(true)
        .setTimeoutAfter((message.data.getValue("expires_at").toLong() * 1000 - System.currentTimeMillis()).coerceAtLeast(1))
        .setContentIntent(pending).build()
      manager(this).notify(id, 0, alert)
    }
  }

  companion object {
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
