package ai.multica.taskpush

import org.json.JSONObject

internal data class PreviewDecision(
  val title: String? = null,
  val body: String? = null,
  val suppressed: Boolean = false,
)

internal data class NotificationContent(
  val title: String,
  val body: String,
  val publicTitle: String,
  val publicBody: String,
)

internal object NotificationPreview {
  private const val MAX_STATUS = 100
  private const val MAX_TITLE = 240
  private const val MAX_SUMMARY = 240

  fun decide(
    status: Int,
    body: String,
    statusLabel: (String) -> String?,
    issueFormat: (String, String) -> String,
    chatFormat: (String) -> String,
    chatFallback: String,
  ): PreviewDecision {
    if (status == 403 || status == 404) return PreviewDecision(suppressed = true)
    if (status !in 200..299) return PreviewDecision()

    val response = try { JSONObject(body) } catch (_: Exception) { return PreviewDecision() }
    if (response.optBoolean("suppressed", false)) return PreviewDecision(suppressed = true)

    return when (response.optString("kind")) {
      "issue" -> {
        val statusKey = clean(response.optString("status"), MAX_STATUS)
        val statusName = clean(response.optString("status_name"), MAX_STATUS)
        val title = clean(response.optString("title"), MAX_TITLE)
        if (statusKey.isEmpty() || title.isEmpty()) {
          PreviewDecision()
        } else {
          val label = statusName.ifEmpty {
            statusLabel(statusKey) ?: statusLabel("unknown") ?: "Task update"
          }
          PreviewDecision(
            title = issueFormat(label, title),
            body = clean(response.optString("comment_summary"), MAX_SUMMARY).ifEmpty { null },
          )
        }
      }
      "chat" -> {
        val title = clean(response.optString("title"), MAX_TITLE).ifEmpty { chatFallback }
        PreviewDecision(
          title = chatFormat(title),
          body = clean(response.optString("comment_summary"), MAX_SUMMARY).ifEmpty { null },
        )
      }
      else -> PreviewDecision()
    }
  }

  fun content(decision: PreviewDecision, publicTitle: String, publicBody: String): NotificationContent {
    return NotificationContent(
      title = decision.title ?: publicTitle,
      body = decision.body ?: decision.title ?: publicBody,
      publicTitle = publicTitle,
      publicBody = publicBody,
    )
  }

  internal fun clean(value: String, limit: Int): String {
    val safe = buildString(value.length) {
      value.forEach { char ->
        if (Character.isISOControl(char) || Character.getType(char) == Character.FORMAT.toInt()) append(' ')
        else append(char)
      }
    }
    val collapsed = safe.trim().replace(Regex("\\s+"), " ")
    if (collapsed.length <= limit) return collapsed
    return collapsed.take((limit - 1).coerceAtLeast(1)).trimEnd() + "…"
  }
}
