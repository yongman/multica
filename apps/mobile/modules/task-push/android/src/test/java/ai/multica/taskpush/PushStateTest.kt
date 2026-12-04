package ai.multica.taskpush

import java.io.File
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [32], manifest = Config.NONE)
class PushStateTest {
  private val context get() = RuntimeEnvironment.getApplication()

  @Before fun reset() {
    File(context.noBackupFilesDir, "task-push.json").delete()
    PushState.write(context, PushState.read(context).put("enabled", true))
  }

  private fun message(s: JSONObject) = mapOf(
    "v" to "1", "delivery_id" to "ac5ecdd0-4f13-4c42-9622-558405322705",
    "binding_id" to s.getString("binding_id"), "backend_id" to s.getString("backend_id"),
    "generation" to s.getLong("generation").toString(),
    "expires_at" to (System.currentTimeMillis() / 1000 + 600).toString()
  )

  @Test fun offlineLogoutPersistsRevocationAndRejectsOldAlerts() {
    val bound = PushState.binding(context, "user-a", "backend-a", "https://old.example/api-root")
    val data = message(bound)
    assertTrue(PushState.accept(context, data, false))
    PushState.retire(context)
    assertFalse(PushState.accept(context, data, false))
    val retired = PushState.read(context)
    val revoke = retired.getJSONArray("revocations").getJSONObject(0)
    assertEquals("https://old.example/api-root", revoke.getString("api_url"))
    assertEquals(bound.getString("installation_id"), revoke.getString("installation_id"))
    assertTrue(revoke.getLong("generation") > bound.getLong("generation"))
    assertFalse(retired.has("user_id"))
    assertFalse(retired.has("binding_id"))
    val next = PushState.binding(context, "user-b", "backend-b", "https://new.example")
    assertTrue(next.getLong("generation") > revoke.getLong("generation"))
    assertFalse(PushState.accept(context, data, false))
    assertNotEquals(bound.getString("secret"), next.getString("secret"))
    assertNotEquals(bound.getString("installation_id"), next.getString("installation_id"))
    val returned = PushState.binding(context, "user-a", "backend-a", "https://old.example/api-root")
    assertEquals(bound.getString("secret"), returned.getString("secret"))
    assertEquals(bound.getString("installation_id"), returned.getString("installation_id"))
  }

  @Test fun explicitRevokePersistsOptOutAndRelayTombstoneAcrossTokenRefresh() {
    val bound = PushState.binding(context, "user", "backend", "https://relay.example")
    val data = message(bound)
    assertTrue(PushState.accept(context, data, false))
    PushState.disable(context)
    PushState.rotateToken(context, "new-fcm-token")
    val state = PushState.read(context)
    assertFalse(state.getBoolean("enabled"))
    assertFalse(PushState.accept(context, data, false))
    val revoke = state.getJSONArray("revocations").getJSONObject(0)
    assertEquals("https://relay.example", revoke.getString("api_url"))
    assertTrue(revoke.getLong("generation") > bound.getLong("generation"))
  }

  @Test fun retirementAlsoInvalidatesAnUnboundPendingTokenCallback() {
    val before = PushState.read(context).getLong("generation")
    PushState.retire(context)
    assertTrue(PushState.read(context).getLong("generation") > before)
  }

  @Test fun tokenRotationAndDuplicateCallbacks() {
    val before = PushState.binding(context, "user", "backend", "https://api.example")
    val oldMessage = message(before)
    assertTrue(PushState.accept(context, oldMessage, true))
    assertFalse(PushState.accept(context, oldMessage, true))
    PushState.rotateToken(context, "new-fcm-token")
    val after = PushState.read(context)
    assertTrue(after.getLong("generation") > before.getLong("generation"))
    assertNotEquals(before.getString("binding_id"), after.getString("binding_id"))
    assertFalse(PushState.accept(context, oldMessage, false))
    val generation = after.getLong("generation")
    PushState.rotateToken(context, "new-fcm-token")
    assertEquals(generation, PushState.read(context).getLong("generation"))
  }

  @Test fun previewSnapshotsCapabilityBeforeNetworkAndCommitsAfterGenerationCheck() {
    val bound = PushState.binding(context, "user", "backend", "https://api.example")
    val data = message(bound)
    val request = PushState.previewRequest(context, data)
    assertNotNull(request)
    val preview = JSONObject(request!!)
    assertEquals(data["delivery_id"], preview.getString("delivery_id"))
    assertEquals(bound.getString("installation_id"), preview.getString("installation_id"))
    assertEquals(bound.getString("secret"), preview.getString("secret"))
    assertEquals(bound.getLong("generation"), preview.getLong("generation"))
    assertTrue(PushState.complete(context, data))
    assertFalse(PushState.complete(context, data))
    PushState.rotateToken(context, "rotated-token")
    assertFalse(PushState.complete(context, data))
  }

  @Test fun pendingTapSurvivesReadsUntilExactAcknowledgement() {
    val bound = PushState.binding(context, "user", "backend", "https://api.example")
    val raw = JSONObject(message(bound)).toString()
    PushState.write(context, PushState.read(context).put("tap", raw))
    assertEquals(raw, PushState.peekTap(context))
    assertEquals(raw, PushState.peekTap(context))
    val newer = JSONObject(message(bound)).put("delivery_id", java.util.UUID.randomUUID().toString()).toString()
    PushState.write(context, PushState.read(context).put("tap", newer))
    PushState.ackTap(context, raw)
    assertEquals(newer, PushState.peekTap(context))
    PushState.ackTap(context, newer)
    assertEquals("", PushState.peekTap(context))
  }

  @Test fun expiredRotatedAndRetiredTapsCannotBeRetried() {
    val bound = PushState.binding(context, "user", "backend", "https://api.example")
    val raw = JSONObject(message(bound)).toString()
    val expired = JSONObject(raw).put("expires_at", (System.currentTimeMillis() / 1000 - 1).toString()).toString()
    PushState.write(context, PushState.read(context).put("tap", expired))
    assertEquals("", PushState.peekTap(context))
    assertFalse(PushState.read(context).has("tap"))
    PushState.write(context, PushState.read(context).put("tap", raw))
    PushState.rotateToken(context, "rotated-token")
    assertEquals("", PushState.peekTap(context))
    PushState.write(context, PushState.read(context).put("tap", raw))
    PushState.retire(context)
    assertEquals("", PushState.peekTap(context))
  }
}
