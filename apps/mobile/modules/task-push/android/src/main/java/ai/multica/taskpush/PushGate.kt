package ai.multica.taskpush

internal object PushGate {
  private val uuid = Regex("^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$")

  fun accepts(
    data: Map<String, String>,
    binding: String,
    backend: String,
    generation: Long,
    now: Long
  ): Boolean {
    val expires = data["expires_at"]?.toLongOrNull() ?: return false
    return binding.isNotEmpty() && data["v"] == "1" &&
      data["binding_id"] == binding && data["backend_id"] == backend &&
      data["generation"]?.toLongOrNull() == generation &&
      uuid.matches(data["delivery_id"] ?: "") && expires > now && expires <= now + 3600
  }
}
