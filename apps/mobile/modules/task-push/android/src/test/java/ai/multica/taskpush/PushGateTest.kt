package ai.multica.taskpush

import org.junit.Assert.*
import org.junit.Test

class PushGateTest {
  private val valid = mapOf("v" to "1", "delivery_id" to "ac5ecdd0-4f13-4c42-9622-558405322705",
    "binding_id" to "binding", "backend_id" to "backend", "generation" to "8", "expires_at" to "1200")
  private fun accepts(data: Map<String, String>) = PushGate.accepts(data, "binding", "backend", 8, 1000)

  @Test fun currentBindingOnly() {
    assertTrue(accepts(valid))
    for (key in listOf("v", "delivery_id", "binding_id", "backend_id", "generation", "expires_at")) {
      assertFalse("reject missing $key", accepts(valid - key))
      assertFalse("reject invalid $key", accepts(valid + (key to "invalid")))
    }
    assertFalse(PushGate.accepts(valid, "retired", "backend", 9, 1000))
    assertFalse(PushGate.accepts(valid, "", "backend", 8, 1000))
    assertFalse(accepts(valid + ("expires_at" to "999")))
    assertFalse(accepts(valid + ("expires_at" to "4601")))
  }
}
