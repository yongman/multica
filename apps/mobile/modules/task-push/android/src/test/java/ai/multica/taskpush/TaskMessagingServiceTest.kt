package ai.multica.taskpush

import android.app.Notification
import android.content.Intent
import android.content.pm.ActivityInfo
import android.content.pm.PackageManager
import android.content.pm.ResolveInfo
import android.os.Bundle
import androidx.core.app.NotificationCompat
import com.google.firebase.messaging.RemoteMessage
import java.io.File
import java.util.UUID
import java.util.concurrent.TimeUnit
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import okhttp3.mockwebserver.SocketPolicy
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowLog

/**
 * End-to-end native regression suite driving TaskMessagingService directly
 * through PushState -> RelayTransport -> loopback HTTPS /v1/preview ->
 * NotificationPreview -> NotificationManager.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [32], qualifiers = "zh-rCN")
class TaskMessagingServiceTest {
  private val app get() = RuntimeEnvironment.getApplication()
  private val upstream = "https://upstream.example.test"
  private val backendId = "11111111-1111-4111-8111-111111111111"

  private lateinit var server: MockWebServer
  private lateinit var tls: HandshakeCertificates
  private lateinit var bound: JSONObject

  @Before fun setup() {
    ShadowLog.clear()
    File(app.noBackupFilesDir, "task-push.json").delete()

    val certificate = HeldCertificate.Builder()
      .commonName("localhost")
      .addSubjectAlternativeName("localhost")
      .build()
    val serverTls = HandshakeCertificates.Builder().heldCertificate(certificate).build()
    tls = HandshakeCertificates.Builder().addTrustedCertificate(certificate.certificate).build()
    server = MockWebServer().apply {
      useHttps(serverTls.sslSocketFactory(), false)
      start()
    }

    val pkgInfo = app.packageManager.getPackageInfo(app.packageName, PackageManager.GET_META_DATA)
    pkgInfo.applicationInfo!!.metaData = Bundle().apply {
      putString(RelayTransport.Config.RELAY_KEY, server.url("/").toString())
      putString(RelayTransport.Config.UPSTREAM_KEY, upstream)
    }
    shadowOf(app.packageManager).installPackage(pkgInfo)

    val launcherIntent = Intent(Intent.ACTION_MAIN).apply {
      addCategory(Intent.CATEGORY_LAUNCHER)
      setPackage(app.packageName)
    }
    val activityInfo = ActivityInfo().apply {
      packageName = app.packageName
      name = "${app.packageName}.MainActivity"
      applicationInfo = pkgInfo.applicationInfo
    }
    shadowOf(app.packageManager).addResolveInfoForIntent(
      launcherIntent,
      ResolveInfo().apply { this.activityInfo = activityInfo },
    )
    assertNotNull(app.packageManager.getLaunchIntentForPackage(app.packageName))

    TaskMessagingService.channel(app)
    shadowOf(TaskMessagingService.manager(app)).setNotificationsEnabled(true)
    PushState.write(app, PushState.read(app).put("enabled", true))
    bound = PushState.binding(app, "user-1", backendId, upstream)
  }

  @After fun cleanup() {
    server.shutdown()
  }

  private fun createService(
    previewCallTimeoutMs: Long = RelayTransport.PREVIEW_CALL_TIMEOUT_MS,
  ): TaskMessagingService {
    val service = Robolectric.buildService(TaskMessagingService::class.java).create().get()
    service.relayTransportFactory = { context ->
      RelayTransport(
        RelayTransport.Config.fromContext(context),
        OkHttpClient.Builder().sslSocketFactory(tls.sslSocketFactory(), tls.trustManager),
        previewCallTimeoutMs = previewCallTimeoutMs,
      )
    }
    return service
  }

  private fun remoteMessage(
    state: JSONObject = bound,
    deliveryId: String = UUID.randomUUID().toString(),
  ): Pair<String, RemoteMessage> {
    val data = mapOf(
      "v" to "1",
      "delivery_id" to deliveryId,
      "binding_id" to state.getString("binding_id"),
      "backend_id" to state.getString("backend_id"),
      "generation" to state.getLong("generation").toString(),
      "expires_at" to (System.currentTimeMillis() / 1000 + 600).toString(),
    )
    val message = RemoteMessage.Builder("sender@fcm.googleapis.com")
      .setData(data)
      .build()
    return deliveryId to message
  }

  private fun postedNotifications(): List<Notification> =
    shadowOf(TaskMessagingService.manager(app)).allNotifications

  private fun notificationByTag(deliveryId: String): Notification? =
    shadowOf(TaskMessagingService.manager(app)).getNotification(deliveryId, 0)

  private fun assertPublicVersionGeneric(notification: Notification) {
    assertEquals(NotificationCompat.VISIBILITY_PRIVATE, notification.visibility)
    val publicVersion = requireNotNull(notification.publicVersion) {
      "Notification must carry a redacted publicVersion"
    }
    assertEquals(NotificationCompat.VISIBILITY_PUBLIC, publicVersion.visibility)
    assertEquals("Multica", publicVersion.extras.getCharSequence(Notification.EXTRA_TITLE)?.toString())
    assertEquals(
      "你有一条任务更新，打开 Multica 查看。",
      publicVersion.extras.getCharSequence(Notification.EXTRA_TEXT)?.toString(),
    )
  }

  @Test fun issuePreviewPostsLocalizedTitleCommentSummaryAndGenericPublicVersion() {
    val service = createService()
    val (deliveryId, message) = remoteMessage()
    val commentSummary = "已完成请求信封修复并补充端到端原生测试，待验收"
    server.enqueue(
      MockResponse().setResponseCode(200).setBody(
        JSONObject()
          .put("kind", "issue")
          .put("status", "in_review")
          .put("title", "实现 multica 消息推送")
          .put("comment_summary", commentSummary)
          .toString(),
      ),
    )

    service.onMessageReceived(message)

    val received = requireNotNull(server.takeRequest(2, TimeUnit.SECONDS))
    assertEquals("POST", received.method)
    assertEquals("/v1/preview", received.path)
    assertNull(received.getHeader("Authorization"))
    assertNull(received.getHeader("Cookie"))
    val body = JSONObject(received.body.readUtf8())
    assertEquals(deliveryId, body.getString("delivery_id"))
    assertEquals(bound.getString("installation_id"), body.getString("installation_id"))
    assertEquals(bound.getString("secret"), body.getString("secret"))
    assertEquals(bound.getString("binding_id"), body.getString("binding_id"))
    assertEquals(bound.getLong("generation"), body.getLong("generation"))

    val notifications = postedNotifications()
    assertEquals(1, notifications.size)
    val posted = requireNotNull(notificationByTag(deliveryId))
    assertEquals(
      "审核中: 实现 multica 消息推送",
      posted.extras.getCharSequence(Notification.EXTRA_TITLE)?.toString(),
    )
    assertEquals(commentSummary, posted.extras.getCharSequence(Notification.EXTRA_TEXT)?.toString())
    assertEquals(commentSummary, posted.extras.getCharSequence(Notification.EXTRA_BIG_TEXT)?.toString())
    assertPublicVersionGeneric(posted)

    // Duplicate FCM delivery with the same delivery_id must not post a second alert.
    server.enqueue(MockResponse().setResponseCode(200).setBody("""{"kind":"issue","status":"in_review","title":"dup"}"""))
    service.onMessageReceived(message)
    assertEquals(1, postedNotifications().size)
  }

  @Test fun issuePreviewWithoutCommentFallsBackToFormattedTitleAsBody() {
    val service = createService()
    val (deliveryId, message) = remoteMessage()
    server.enqueue(
      MockResponse().setResponseCode(200).setBody(
        JSONObject()
          .put("kind", "issue")
          .put("status", "in_review")
          .put("title", "实现 multica 消息推送")
          .toString(),
      ),
    )

    service.onMessageReceived(message)

    assertNotNull(server.takeRequest(2, TimeUnit.SECONDS))
    assertEquals(1, postedNotifications().size)
    val posted = requireNotNull(notificationByTag(deliveryId))
    assertEquals(
      "审核中: 实现 multica 消息推送",
      posted.extras.getCharSequence(Notification.EXTRA_TITLE)?.toString(),
    )
    assertEquals(
      "审核中: 实现 multica 消息推送",
      posted.extras.getCharSequence(Notification.EXTRA_TEXT)?.toString(),
    )
    assertEquals(
      "审核中: 实现 multica 消息推送",
      posted.extras.getCharSequence(Notification.EXTRA_BIG_TEXT)?.toString(),
    )
    assertPublicVersionGeneric(posted)
  }

  @Test fun chatPreviewPostsLocalizedTitleSummaryAndEmptyTitleFallback() {
    val service = createService()

    val (firstDeliveryId, first) = remoteMessage()
    server.enqueue(
      MockResponse().setResponseCode(200).setBody(
        JSONObject()
          .put("kind", "chat")
          .put("title", "发布讨论")
          .put("comment_summary", "已确认今晚发版窗口")
          .toString(),
      ),
    )
    service.onMessageReceived(first)
    assertNotNull(server.takeRequest(2, TimeUnit.SECONDS))

    val (secondDeliveryId, second) = remoteMessage()
    server.enqueue(
      MockResponse().setResponseCode(200).setBody(
        JSONObject()
          .put("kind", "chat")
          .put("title", "")
          .toString(),
      ),
    )
    service.onMessageReceived(second)
    assertNotNull(server.takeRequest(2, TimeUnit.SECONDS))

    assertEquals(2, postedNotifications().size)
    val firstPosted = requireNotNull(notificationByTag(firstDeliveryId))
    assertEquals("聊天回复: 发布讨论", firstPosted.extras.getCharSequence(Notification.EXTRA_TITLE)?.toString())
    assertEquals("已确认今晚发版窗口", firstPosted.extras.getCharSequence(Notification.EXTRA_TEXT)?.toString())
    assertEquals("已确认今晚发版窗口", firstPosted.extras.getCharSequence(Notification.EXTRA_BIG_TEXT)?.toString())
    assertPublicVersionGeneric(firstPosted)

    val secondPosted = requireNotNull(notificationByTag(secondDeliveryId))
    assertEquals("聊天回复: 新聊天回复", secondPosted.extras.getCharSequence(Notification.EXTRA_TITLE)?.toString())
    assertEquals("聊天回复: 新聊天回复", secondPosted.extras.getCharSequence(Notification.EXTRA_TEXT)?.toString())
    assertEquals("聊天回复: 新聊天回复", secondPosted.extras.getCharSequence(Notification.EXTRA_BIG_TEXT)?.toString())
    assertPublicVersionGeneric(secondPosted)
  }

  @Test fun relaySuppressionForbiddenAndNotFoundPostNoNotification() {
    val service = createService()
    val responses = listOf(
      MockResponse().setResponseCode(200).setBody("""{"suppressed":true}"""),
      MockResponse().setResponseCode(403),
      MockResponse().setResponseCode(404),
    )

    for (response in responses) {
      server.enqueue(response)
      val (_, message) = remoteMessage()
      service.onMessageReceived(message)
      val received = requireNotNull(server.takeRequest(2, TimeUnit.SECONDS))
      assertEquals("/v1/preview", received.path)
    }

    assertTrue("Suppressed/403/404 deliveries must not post notifications", postedNotifications().isEmpty())
  }

  @Test fun serverErrorAndTimeoutGracefullyDegradeToGenericNotificationWithRedactedLogs() {
    val service = createService(previewCallTimeoutMs = 250L)

    // 5xx response degrades to generic copy and logs only the status category.
    val (errorDeliveryId, errorMessage) = remoteMessage()
    server.enqueue(MockResponse().setResponseCode(503).setBody("secret-upstream-detail"))
    service.onMessageReceived(errorMessage)
    assertNotNull(server.takeRequest(2, TimeUnit.SECONDS))

    // Network timeout degrades to generic copy and logs only the exception class name.
    val (timeoutDeliveryId, timeoutMessage) = remoteMessage()
    server.enqueue(MockResponse().setSocketPolicy(SocketPolicy.NO_RESPONSE))
    service.onMessageReceived(timeoutMessage)
    assertNotNull(server.takeRequest(2, TimeUnit.SECONDS))

    assertEquals(2, postedNotifications().size)
    for (deliveryId in listOf(errorDeliveryId, timeoutDeliveryId)) {
      val posted = requireNotNull(notificationByTag(deliveryId))
      assertEquals("Multica", posted.extras.getCharSequence(Notification.EXTRA_TITLE)?.toString())
      assertEquals(
        "你有一条任务更新，打开 Multica 查看。",
        posted.extras.getCharSequence(Notification.EXTRA_TEXT)?.toString(),
      )
      assertEquals(
        "你有一条任务更新，打开 Multica 查看。",
        posted.extras.getCharSequence(Notification.EXTRA_BIG_TEXT)?.toString(),
      )
      assertPublicVersionGeneric(posted)
    }

    val logs = ShadowLog.getLogsForTag(TaskMessagingService.TAG).map { it.msg }
    assertTrue("Expected sanitized HTTP 503 fallback log, got: $logs", logs.any { it.contains("http_503") })
    assertTrue(
      "Expected sanitized timeout exception class log, got: $logs",
      logs.any { it.contains("InterruptedIOException") || it.contains("SocketTimeoutException") },
    )
    val sensitive = listOf(
      bound.getString("secret"),
      bound.getString("installation_id"),
      bound.getString("binding_id"),
      errorDeliveryId,
      timeoutDeliveryId,
      "secret-upstream-detail",
    )
    for (line in logs) {
      for (token in sensitive) {
        assertFalse("Fallback log leaked sensitive value: $line", line.contains(token))
      }
    }
  }

  @Test fun concurrentSignOutAndRevocationDuringInFlightPreviewSuppressNotification() {
    val validPreview = JSONObject()
      .put("kind", "issue")
      .put("status", "in_review")
      .put("title", "实现 multica 消息推送")
      .put("comment_summary", "并发退登期间不应展示")
      .toString()

    // Case 1: Sign-out (retire) races while /v1/preview is in flight.
    server.dispatcher = object : Dispatcher() {
      override fun dispatch(request: RecordedRequest): MockResponse {
        PushState.retire(app)
        return MockResponse().setResponseCode(200).setBody(validPreview)
      }
    }
    val service = createService()
    val (_, signOutMessage) = remoteMessage(bound)
    service.onMessageReceived(signOutMessage)
    assertNotNull(server.takeRequest(2, TimeUnit.SECONDS))
    assertTrue("Notification must be suppressed after concurrent sign-out", postedNotifications().isEmpty())

    // Case 2: Explicit revoke (disable) races while /v1/preview is in flight.
    PushState.write(app, PushState.read(app).put("enabled", true))
    val rebound = PushState.binding(app, "user-1", backendId, upstream)
    server.dispatcher = object : Dispatcher() {
      override fun dispatch(request: RecordedRequest): MockResponse {
        PushState.disable(app)
        return MockResponse().setResponseCode(200).setBody(validPreview)
      }
    }
    val (_, revokeMessage) = remoteMessage(rebound)
    service.onMessageReceived(revokeMessage)
    assertNotNull(server.takeRequest(2, TimeUnit.SECONDS))
    assertTrue("Notification must be suppressed after concurrent revocation", postedNotifications().isEmpty())
  }
}
