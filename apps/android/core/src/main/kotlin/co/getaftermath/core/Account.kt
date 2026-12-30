package co.getaftermath.core

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import okhttp3.FormBody
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.net.URI
import java.net.URLDecoder
import java.util.Base64

class AccountError(message: String, val signedOut: Boolean = false) : Exception(message)

/** Who is signed in, and until when. */
class AccountSession(val sub: String, val email: String?, val idToken: String, val idUntil: Long, val accessToken: String, val accessUntil: Long, val refreshToken: String) {
    fun toJson() = buildJsonObject {
        put("sub", sub)
        put("email", email)
        put("idToken", idToken)
        put("idUntil", idUntil)
        put("accessToken", accessToken)
        put("accessUntil", accessUntil)
        put("refreshToken", refreshToken)
    }

    companion object {
        fun of(o: JsonObject): AccountSession? {
            return AccountSession(
                o.str("sub") ?: return null, o.str("email"), o.str("idToken") ?: return null, o.int("idUntil") ?: 0,
                o.str("accessToken") ?: return null, o.int("accessUntil") ?: 0, o.str("refreshToken") ?: return null,
            )
        }
    }
}

/** A computer of the account, from the Worker's list. */
class AccountHost(val hostId: String, val name: String, val noisePub: String, val routes: List<String>)

/**
 * The Aftermath account: Aftermath's own auth Worker, the phones' public client (PKCE, in the browser). It
 * lists the account's computers and gives tickets for the relay. The refresh token rotates: one refresh at a time.
 */
class Account(private val store: SecretStore, private val issuer: String = "https://auth.getaftermath.co") {
    private val http = OkHttpClient()
    private val refreshing = Mutex()
    private val state = MutableStateFlow(json(store.get(NAME)?.decodeToString().orEmpty()).obj()?.let(AccountSession::of))
    val session: StateFlow<AccountSession?> = state.asStateFlow()

    /** A sign-in in the browser: open [url], then give the redirect to [finish]. Kept through the app's death. */
    fun begin(): String {
        val verifier = B64.encode(randomBytes(32))
        val once = B64.encode(randomBytes(16))
        val nonce = B64.encode(randomBytes(16))
        store.set(PENDING, buildJsonObject {
            put("verifier", verifier)
            put("state", once)
            put("nonce", nonce)
        }.toString().toByteArray())
        return "$issuer/authorize".toHttpUrl().newBuilder()
            .addQueryParameter("response_type", "code").addQueryParameter("client_id", CLIENT).addQueryParameter("redirect_uri", REDIRECT)
            .addQueryParameter("scope", "openid email directory").addQueryParameter("state", once).addQueryParameter("nonce", nonce)
            .addQueryParameter("code_challenge", B64.encode(sha256(verifier.toByteArray()))).addQueryParameter("code_challenge_method", "S256")
            .build().toString()
    }

    suspend fun finish(callback: String) {
        val asked = json(store.get(PENDING)?.decodeToString().orEmpty()).obj() ?: throw AccountError("That sign-in didn't start here. Try again.")
        val uri = URI(callback)
        val q = uri.rawQuery.orEmpty().split('&').associate { it.substringBefore('=') to URLDecoder.decode(it.substringAfter('=', ""), "UTF-8") }
        if (uri.scheme != "aftermath" || uri.host != "auth" || uri.path != "/callback" || q["state"] != asked.str("state") || q["iss"]?.let { it != issuer } == true) throw AccountError("That sign-in didn't start here. Try again.")
        store.set(PENDING, null)
        if (q["error"] == "access_denied") return
        val code = q["code"] ?: throw AccountError("Sign-in failed: ${q["error_description"] ?: q["error"] ?: "no answer"}")
        keep(token(mapOf("grant_type" to "authorization_code", "code" to code, "redirect_uri" to REDIRECT, "code_verifier" to asked.str("verifier").orEmpty()), nonce = asked.str("nonce")))
    }

    private fun keep(session: AccountSession?) {
        store.set(NAME, session?.toJson()?.toString()?.toByteArray())
        state.value = session
    }

    private suspend fun send(request: Request): Pair<Int, JsonObject?> = withContext(Dispatchers.IO) {
        try {
            http.newCall(request).execute().use { it.code to json(it.body.string()).obj() }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            throw AccountError("Can't reach the sign-in server.")
        }
    }

    private suspend fun token(fields: Map<String, String>, nonce: String? = null, sub: String? = null): AccountSession {
        val form = FormBody.Builder().add("client_id", CLIENT).apply { fields.forEach { (k, v) -> add(k, v) } }.build()
        val (status, m) = send(Request.Builder().url("$issuer/token").post(form).build())
        if (status != 200 || m == null) {
            if (m?.str("error") == "invalid_grant" && "refresh_token" in fields) throw AccountError("You're signed out. Sign in again.", signedOut = true)
            throw AccountError("Sign-in failed: ${m?.str("error_description") ?: "HTTP $status"}")
        }
        val now = System.currentTimeMillis()
        val id = m.str("id_token").orEmpty()
        // Read, not verified: it came straight from the Worker, and the computer checks it.
        val claims = id.split('.').getOrNull(1)?.let { p -> runCatching { json(Base64.getUrlDecoder().decode(p).decodeToString()) }.getOrNull() }.obj()
        val who = claims?.str("sub")
        val until = (claims?.int("exp") ?: 0) * 1000
        if (who.isNullOrEmpty() || claims.str("iss") != issuer || claims.str("aud") != CLIENT || until <= now || (nonce != null && claims.str("nonce") != nonce) || (sub != null && sub != who)) throw AccountError("Unexpected answer from the sign-in server.")
        return AccountSession(who, claims.str("email"), id, until, m.str("access_token").orEmpty(), now + (m.int("expires_in") ?: 3600) * 1000, m.str("refresh_token") ?: throw AccountError("Unexpected answer from the sign-in server."))
    }

    /** A session whose tokens hold for `marginMs` more; `force`: the access token was just refused. */
    private suspend fun fresh(marginMs: Long, force: String? = null): AccountSession = refreshing.withLock {
        val now = state.value ?: throw AccountError("You're signed out. Sign in again.", signedOut = true)
        val left = minOf(now.accessUntil, now.idUntil) - System.currentTimeMillis()
        if (left > marginMs && force != now.accessToken) return now
        val next = try {
            token(mapOf("grant_type" to "refresh_token", "refresh_token" to now.refreshToken), sub = now.sub)
        } catch (e: AccountError) {
            if (e.signedOut && state.value === now) keep(null)
            throw e
        }
        // Signed out while this ran: what came back is dropped.
        if (state.value !== now) throw AccountError("You're signed out. Sign in again.", signedOut = true)
        keep(next)
        next
    }

    private suspend fun authorized(request: (String) -> Request): Pair<Int, JsonObject?> {
        val access = fresh(60_000).accessToken
        val answer = send(request(access))
        return if (answer.first == 401) send(request(fresh(60_000, force = access).accessToken)) else answer
    }

    suspend fun hosts(): List<AccountHost> {
        val (status, m) = authorized { Request.Builder().url("$issuer/directory/macs").header("Authorization", "Bearer $it").build() }
        if (status != 200 || m == null) throw AccountError("The list of computers didn't load.")
        return m.items("macs").sortedByDescending { it.int("updatedAt") ?: 0 }.mapNotNull { r ->
            val noise = r.str("noisePub")?.takeIf { B64.decode(it)?.size == 32 } ?: return@mapNotNull null
            AccountHost(r.str("hostId")?.ifEmpty { null } ?: return@mapNotNull null, r.str("name")?.trim()?.ifEmpty { null } ?: "Computer", noise, r["routes"].arr()?.mapNotNull { (it as? JsonPrimitive)?.content?.takeIf(ROUTE::matches) }?.distinct() ?: emptyList())
        }
    }

    /** Null when the Worker refuses it. */
    suspend fun ticket(hostId: String): RelayTicket? {
        val body = buildJsonObject {
            put("hostId", hostId)
            put("role", "client")
        }.toString()
        val (status, m) = authorized { Request.Builder().url("$issuer/relay/ticket").header("Authorization", "Bearer $it").post(body.toRequestBody("application/json".toMediaType())).build() }
        if (status != 200) return null
        return RelayTicket(m?.str("ticket") ?: return null, m.str("url") ?: return null)
    }

    /** Joins a computer of the account: a fresh key of ours, and the ID token inside Noise's first message. */
    suspend fun join(target: AccountHost, hosts: HostStore, key: DeviceKey, deviceName: String): PairedHost {
        val session = fresh(120_000)
        val payload = buildJsonObject {
            put("v", 1)
            put("idToken", session.idToken)
            put("deviceName", deviceName.take(100))
            put("devicePub", key.publicText)
            put("pushKexPub", B64.encode(JcaDeviceKey(JcaDeviceKey.generate()).publicPoint))
            put("clientNonce", B64.encode(randomBytes(Wire.NONCE_BYTES)))
        }.toString().toByteArray()
        val static = X25519Key()
        val dialer = dialerWith(target.hostId, ::ticket)
        var refused = false
        for (route in target.routes + RELAY_ROUTE) {
            val stream = try {
                dialer.connect(route, 6_000)
            } catch (e: Exception) {
                if (e is CancellationException && e !is kotlinx.coroutines.TimeoutCancellationException) throw e
                continue
            }
            val began = System.nanoTime()
            val reply = try {
                NoiseStream.open(stream, target.hostId, static, B64.decode(target.noisePub)!!, payload, 10_000).let { (s, reply) ->
                    s.close()
                    json(reply.decodeToString()).obj()
                }
            } catch (e: NoiseRefused) {
                // One that ran out of time never answered; one that said no did so at once.
                refused = refused || System.nanoTime() - began < 9_000_000_000
                continue
            }
            val deviceId = reply?.str("deviceId") ?: throw HostError.BadAnswer()
            hosts.remove(target.hostId)
            val host = PairedHost(target.hostId, "", target.name, deviceId, target.routes, route.takeIf { it != RELAY_ROUTE }, reply.str("pairedAs") == "owner", target.noisePub, session.sub)
            hosts.admitted(host, static)
            return host
        }
        throw HostError.Unreachable(if (refused) "${target.name} didn't accept this phone. Check that it is signed in to your account." else "Can't reach ${target.name}. Is it on?")
    }

    /** Signed out here at once; the Worker is told as far as it can be. */
    suspend fun signOut() {
        val now = state.value ?: return
        keep(null)
        runCatching { send(Request.Builder().url("$issuer/revoke").post(FormBody.Builder().add("client_id", CLIENT).add("token", now.refreshToken).add("token_type_hint", "refresh_token").build()).build()) }
    }

    companion object {
        /** The Worker's client for phones; the computer lets a P-256 device in with this audience. */
        private const val CLIENT = "aftermath-ios"
        const val REDIRECT = "aftermath://auth/callback"
        private const val NAME = "account"
        private const val PENDING = "account.pending"
        private val ROUTE = Regex("""(\[[0-9a-fA-F:.]+]|[A-Za-z0-9.-]+):\d{1,5}""")
    }
}
