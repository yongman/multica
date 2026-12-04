package ai.multica.taskpush

import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [32], manifest = Config.NONE)
class NotificationPreviewTest {
  private fun decide(body: String, status: Int = 200) = NotificationPreview.decide(
    status = status,
    body = body,
    statusLabel = { key -> mapOf("in_review" to "审核中", "unknown" to "任务更新")[key] },
    issueFormat = { state, title -> "$state: $title" },
    chatFormat = { title -> "聊天回复: $title" },
    chatFallback = "新聊天回复",
  )

  @Test fun issueUsesLocalizedStandardStatusAndSanitizedTitle() {
    val result = decide("""{"kind":"issue","status":"in_review","title":"实现\nmultica\u0000消息推送"}""")
    assertFalse(result.suppressed)
    assertEquals("审核中: 实现 multica 消息推送", result.text)
  }

  @Test fun customStatusNameWinsOverStatusKey() {
    val result = decide("""{"kind":"issue","status":"customer_review","status_name":"客户审核","title":"任务"}""")
    assertEquals("客户审核: 任务", result.text)
  }

  @Test fun chatTitleAndEmptyTitleFallbackAreFormatted() {
    assertEquals("聊天回复: 发布讨论", decide("""{"kind":"chat","title":"发布讨论"}""").text)
    assertEquals("聊天回复: 新聊天回复", decide("""{"kind":"chat","title":""}""").text)
  }

  @Test fun suppressionAndMalformedResponsesDoNotInventContent() {
    assertTrue(decide("""{"suppressed":true}""").suppressed)
    assertNull(decide("""{"kind":"issue","status":"in_review"}""").text)
    assertFalse(decide("not-json").suppressed)
    assertNull(decide("not-json").text)
    assertTrue(decide("", 404).suppressed)
    assertFalse(decide("", 503).suppressed)
  }
}
