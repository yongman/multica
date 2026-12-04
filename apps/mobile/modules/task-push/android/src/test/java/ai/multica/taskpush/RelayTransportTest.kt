package ai.multica.taskpush

import android.content.pm.PackageManager
import android.os.Bundle
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import okhttp3.CookieJar
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

/** Executes the production transport against loopback HTTPS, not an XHR/fetch mock. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [32], manifest = Config.NONE)
class RelayTransportTest {
  private lateinit var source: MockWebServer
  private lateinit var destination: MockWebServer
  private lateinit var transport: RelayTransport
  private lateinit var tls: HandshakeCertificates
  private val upstream = "https://upstream.example.test"
  private val routes = mapOf("/v1/authorize" to "POST", "/v1/config" to "GET",
    "/v1/registration" to "PUT", "/v1/resolve" to "POST", "/v1/revoke" to "POST",
    "/v1/preview" to "POST")

  @Before fun setup() {
    val certificate = HeldCertificate.Builder().commonName("localhost").addSubjectAlternativeName("localhost").build()
    val serverTls = HandshakeCertificates.Builder().heldCertificate(certificate).build()
    tls = HandshakeCertificates.Builder().addTrustedCertificate(certificate.certificate).build()
    source = MockWebServer().apply { useHttps(serverTls.sslSocketFactory(), false); start() }
    destination = MockWebServer().apply { useHttps(serverTls.sslSocketFactory(), false); start() }
    transport = createTransport(source.url("/").toString())
  }

  private fun createTransport(origin: String) = RelayTransport(RelayTransport.Config(origin, upstream),
    OkHttpClient.Builder().sslSocketFactory(tls.sslSocketFactory(), tls.trustManager))

  @After fun cleanup() { source.shutdown(); destination.shutdown() }

  private fun input(path: String): JSONObject {
    val obj = JSONObject().put("origin", source.url("/").toString()).put("upstream", upstream)
      .put("path", path).put("method", routes.getValue(path))
    if (path != "/v1/revoke" && path != "/v1/preview") obj.put("token", "synthetic-login-token")
    if (path != "/v1/config") {
      val body = if (path == "/v1/preview") JSONObject()
        .put("delivery_id", "ac5ecdd0-4f13-4c42-9622-558405322705")
        .put("installation_id", "7b2d9fd2-8a09-4d4f-8ea8-179e2a11d99d")
        .put("secret", "synthetic-device-capability")
        .put("binding_id", "a0a83e11-14b6-4852-a4ef-0d27db0b4f6a")
        .put("generation", 8)
      else JSONObject()
        .put("credential", "synthetic-personal-token").put("token", "synthetic-fcm-token")
        .put("secret", "synthetic-device-capability")
      obj.put("body", body.toString())
    }
    return obj
  }

  private fun request(obj: JSONObject): RelayTransport.Reply {
    val latch = CountDownLatch(1)
    var reply: RelayTransport.Reply? = null
    transport.request(obj.toString(), { reply = it; latch.countDown() }, { latch.countDown() })
    assertTrue("Native request must complete", latch.await(10, TimeUnit.SECONDS))
    return requireNotNull(reply) { "Native HTTPS request failed" }
  }

  @Test fun nativeHttpsRequestsUseOnlyPinnedOriginAndExplicitAuthentication() {
    for (path in routes.keys) {
      source.enqueue(MockResponse().setResponseCode(204))
      assertEquals(204, request(input(path)).status)
      val received = requireNotNull(source.takeRequest(1, TimeUnit.SECONDS))
      assertEquals(path, received.path)
      assertEquals(routes[path], received.method)
      assertNull(received.getHeader("Cookie"))
      if (path == "/v1/revoke" || path == "/v1/preview") assertNull(received.getHeader("Authorization"))
      else assertEquals("Bearer synthetic-login-token", received.getHeader("Authorization"))
    }
    assertEquals(0, destination.requestCount)
  }

  @Test fun blockingPreviewBuildsEnvelopeAndDoesNotReturnBeforeResponseIsRead() {
    val previewBody = JSONObject()
      .put("delivery_id", "ac5ecdd0-4f13-4c42-9622-558405322705")
      .put("installation_id", "7b2d9fd2-8a09-4d4f-8ea8-179e2a11d99d")
      .put("secret", "synthetic-device-capability")
      .put("binding_id", "a0a83e11-14b6-4852-a4ef-0d27db0b4f6a")
      .put("generation", 8)
      .toString()
    source.enqueue(MockResponse().setResponseCode(200).setBody("""{"suppressed":true}""")
      .setBodyDelay(150, TimeUnit.MILLISECONDS))
    val started = System.nanoTime()
    val reply = transport.previewBlocking(previewBody)
    val elapsed = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - started)
    assertEquals(200, reply.status)
    assertEquals("""{"suppressed":true}""", reply.body)
    assertTrue("blocking preview returned too early: ${elapsed}ms", elapsed >= 100)
    val received = requireNotNull(source.takeRequest(1, TimeUnit.SECONDS))
    assertEquals("/v1/preview", received.path)
    assertEquals("POST", received.method)
    assertNull(received.getHeader("Authorization"))
    assertNull(received.getHeader("Cookie"))
    assertEquals("no-store", received.getHeader("Cache-Control"))
    assertEquals(previewBody, received.body.readUtf8())
    assertEquals(0, destination.requestCount)
  }

  @Test fun previewBlockingEnforcesOriginRedirectAndSizePolicies() {
    for (code in listOf(301, 302, 303, 307, 308)) {
      destination.enqueue(MockResponse().setResponseCode(200).setBody("""{"kind":"issue"}"""))
      source.enqueue(MockResponse().setResponseCode(code).addHeader("Location", destination.url("/v1/preview")))
      assertEquals(code, transport.previewBlocking("""{"delivery_id":"x"}""").status)
      assertNotNull(source.takeRequest(1, TimeUnit.SECONDS))
      assertEquals(0, destination.requestCount)
    }

    assertThrows(IllegalArgumentException::class.java) {
      transport.previewBlocking("a".repeat(16 * 1024 + 1))
    }

    source.enqueue(MockResponse().setResponseCode(200).setBody("b".repeat(64 * 1024 + 1)))
    assertThrows(IllegalArgumentException::class.java) {
      transport.previewBlocking("""{"delivery_id":"x"}""")
    }
    assertNotNull(source.takeRequest(1, TimeUnit.SECONDS))

    for (origin in listOf("", "http://localhost", "https://user:secret@localhost", "https://localhost/path")) {
      val bad = createTransport(origin)
      assertThrows(IllegalArgumentException::class.java) { bad.previewBlocking("""{"delivery_id":"x"}""") }
    }
  }

  @Test fun previewClientUsesMobileFriendlyBoundedTimeoutsAndSecuritySettings() {
    assertEquals(4_000, transport.previewClient.connectTimeoutMillis)
    assertEquals(6_000, transport.previewClient.readTimeoutMillis)
    assertEquals(8_000, transport.previewClient.callTimeoutMillis)
    assertFalse(transport.previewClient.followRedirects)
    assertFalse(transport.previewClient.followSslRedirects)
    assertEquals(CookieJar.NO_COOKIES, transport.previewClient.cookieJar)
  }

  @Test fun nativeHttpsOriginPolicyAppliesToEveryRouteAndRedirectStatus() {
    for (code in listOf(301, 302, 303, 307, 308)) {
      for (path in routes.keys) {
        destination.enqueue(MockResponse().setResponseCode(204))
        source.enqueue(MockResponse().setResponseCode(code).addHeader("Location", destination.url("/target")))
        assertEquals(code, request(input(path)).status)
        assertNotNull(source.takeRequest(1, TimeUnit.SECONDS))
        assertEquals("Only the configured origin may receive a relay request", 0, destination.requestCount)
      }
    }
  }

  @Test fun nativePolicyAlsoRejectsSameOriginAndSchemeChangingRedirectDispatch() {
    for (location in listOf(source.url("/another"), source.url("/another").newBuilder().scheme("http").build())) {
      source.enqueue(MockResponse().setResponseCode(307).addHeader("Location", location))
      assertEquals(307, request(input("/v1/authorize")).status)
      assertNotNull(source.takeRequest(1, TimeUnit.SECONDS))
    }
    assertEquals(2, source.requestCount)
    assertEquals(0, destination.requestCount)
  }

  @Test fun invalidOriginsMethodsPathsAndBackendPairsFailBeforeDispatch() {
    val invalid = listOf(
      input("/v1/authorize").put("origin", destination.url("/").toString()),
      input("/v1/authorize").put("origin", source.url("/").newBuilder().scheme("http").build().toString()),
      input("/v1/authorize").put("upstream", "https://other.example.test"),
      input("/v1/authorize").put("path", destination.url("/target").toString()),
      input("/v1/authorize").put("method", "GET"),
      input("/v1/config").put("body", "{}"),
      input("/v1/revoke").put("token", "synthetic-login-token")
    )
    for (obj in invalid) assertThrows(IllegalArgumentException::class.java) { request(obj) }
    for (origin in listOf("", "http://localhost", "https://user:secret@localhost", "https://localhost/path", "https://localhost?q=1")) {
      transport = createTransport(origin)
      assertThrows(IllegalArgumentException::class.java) { request(input("/v1/authorize")) }
    }
    assertEquals(0, source.requestCount)
    assertEquals(0, destination.requestCount)
  }

  @Test fun nativeConfigurationComesFromApplicationMetadata() {
    val context = RuntimeEnvironment.getApplication()
    val info = context.packageManager.getPackageInfo(context.packageName, PackageManager.GET_META_DATA)
    info.applicationInfo!!.metaData = Bundle().apply {
      putString(RelayTransport.Config.RELAY_KEY, source.url("/").toString())
      putString(RelayTransport.Config.UPSTREAM_KEY, upstream)
    }
    shadowOf(context.packageManager).installPackage(info)
    val config = RelayTransport.Config.fromContext(context)
    assertEquals(source.url("/").toString(), config.relay)
    assertEquals(upstream, config.upstream)
    transport = RelayTransport(config, OkHttpClient.Builder().sslSocketFactory(tls.sslSocketFactory(), tls.trustManager))
    source.enqueue(MockResponse().setResponseCode(204))
    assertEquals(204, request(input("/v1/authorize")).status)
  }
}
