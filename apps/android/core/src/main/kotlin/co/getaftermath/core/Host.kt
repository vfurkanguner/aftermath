package co.getaftermath.core

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.text.SimpleDateFormat
import java.util.Locale
import java.util.TimeZone
import kotlin.random.Random

sealed class HostError(message: String) : Exception(message) {
    class Unreachable(why: String) : HostError(why)
    class NotThisHost : HostError("Another computer answered at that address.")
    class BadAnswer : HostError("Unexpected answer from the computer.")
    /** `app`: this app is the older side. */
    class UpdateNeeded(val app: Boolean, hostName: String) : HostError(if (app) "Update this app to connect." else "Update Aftermath on $hostName to connect.")
    class Unpaired : HostError("This phone was removed there.")
}

object Contract {
    fun require(contract: String?, hostName: String) {
        val major = contract?.substringBefore('.')?.toIntOrNull()
        if (major != Wire.CONTRACT_MAJOR) throw HostError.UpdateNeeded(app = major != null && major > Wire.CONTRACT_MAJOR, hostName)
    }
}

/** A computer this phone is paired with. */
data class PairedHost(
    val hostId: String,
    /** Its Ed25519 key; empty for one the account admitted, which Noise alone proves. */
    val hostPub: String,
    val hostName: String,
    val deviceId: String,
    /** `address:port`, best first. */
    val routes: List<String>,
    val lastGoodRoute: String? = null,
    val owner: Boolean = false,
    /** Its Noise static, once this phone's own is registered there: then nothing goes in plain any more. */
    val noisePub: String? = null,
    /** The account that admitted this phone; null for a QR pairing. */
    val account: String? = null,
) {
    fun toJson(): JsonObject = buildJsonObject {
        put("hostId", hostId)
        put("hostPub", hostPub)
        put("hostName", hostName)
        put("deviceId", deviceId)
        put("routes", JsonArray(routes.map(::JsonPrimitive)))
        put("lastGoodRoute", lastGoodRoute)
        put("owner", owner)
        put("noisePub", noisePub)
        put("account", account)
    }

    companion object {
        fun of(o: JsonObject): PairedHost? {
            return PairedHost(
                hostId = o.str("hostId") ?: return null,
                hostPub = o.str("hostPub") ?: return null,
                hostName = o.str("hostName") ?: "Computer",
                deviceId = o.str("deviceId") ?: return null,
                routes = o["routes"].arr()?.mapNotNull { (it as? JsonPrimitive)?.content } ?: emptyList(),
                lastGoodRoute = o.str("lastGoodRoute"),
                owner = o.bool("owner") ?: false,
                noisePub = o.str("noisePub"),
                account = o.str("account"),
            )
        }
    }
}

/** Small secrets by name: sealed with a Keystore key in the app, memory in tests. */
interface SecretStore {
    fun get(name: String): ByteArray?
    /** Null removes it. */
    fun set(name: String, value: ByteArray?)
}

class MemoryStore : SecretStore {
    private val all = java.util.concurrent.ConcurrentHashMap<String, ByteArray>()
    override fun get(name: String) = all[name]
    override fun set(name: String, value: ByteArray?) {
        if (value == null) all.remove(name) else all[name] = value
    }
}

class HostStore(private val store: SecretStore) {
    private val list = MutableStateFlow(json(store.get(HOSTS)?.decodeToString().orEmpty()).arr()?.mapNotNull { it.obj()?.let(PairedHost::of) } ?: emptyList())
    val hosts: StateFlow<List<PairedHost>> = list.asStateFlow()

    @Synchronized
    private fun write(hosts: List<PairedHost>) {
        store.set(HOSTS, JsonArray(hosts.map { it.toJson() }).toString().toByteArray())
        list.value = hosts
    }

    /** Adds it, or replaces the same computer. A new pairing registers a new static. */
    @Synchronized
    fun save(host: PairedHost) {
        val old = list.value.firstOrNull { it.hostId == host.hostId }
        if (old != null && old.deviceId != host.deviceId && host.account == null) store.set(noise(host.hostId), null)
        write(if (old == null) list.value + host else list.value.map { if (it.hostId == host.hostId) host else it })
    }

    /** Only while it is still paired: a connection that ends late does not bring it back. */
    @Synchronized
    fun update(host: PairedHost) {
        if (list.value.any { it.hostId == host.hostId && it.deviceId == host.deviceId }) save(host)
    }

    @Synchronized
    fun remove(hostId: String) {
        write(list.value.filter { it.hostId != hostId })
        store.set(noise(hostId), null)
    }

    @Synchronized
    fun noiseStatic(hostId: String): X25519Key = existingStatic(hostId) ?: X25519Key().also { store.set(noise(hostId), it.raw) }
    fun existingStatic(hostId: String): X25519Key? = store.get(noise(hostId))?.let { X25519Key(it) }
    /** A computer the account joined, with the key it let in. */
    @Synchronized
    fun admitted(host: PairedHost, static: X25519Key) {
        store.set(noise(host.hostId), static.raw)
        save(host)
    }

    fun forgetStatic(hostId: String) = store.set(noise(hostId), null)

    private fun noise(hostId: String) = "noise.$hostId"

    private companion object {
        const val HOSTS = "hosts"
    }
}

/** Opens a stream to `address:port`. */
fun interface Dialer {
    suspend fun connect(route: String, timeoutMs: Long): ByteStream
}

val TcpDialer = Dialer { route, timeoutMs ->
    val port = route.substringAfterLast(':').toIntOrNull() ?: throw HostError.Unreachable("Bad address $route.")
    TcpStream.connect(route.substringBeforeLast(':').removeSurrounding("[", "]"), port, timeoutMs)
}

/** TCP, and the host's room on the relay with this account's tickets. */
fun dialerWith(hostId: String, tickets: (suspend (String) -> RelayTicket?)?): Dialer = Dialer { route, timeoutMs ->
    if (route != RELAY_ROUTE) TcpDialer.connect(route, timeoutMs)
    else RelayStream.connect(hostId, tickets?.invoke(hostId) ?: throw HostError.Unreachable("Sign in to reach it from anywhere."), timeoutMs)
}

class HelloAnswer(val contract: String?, val clockOffsetMs: Long)

/** `GET /hello?c=`: the host proves its key (a null `hostPub`: Noise already did). */
object Hello {
    suspend fun check(route: String, hostId: String, hostPub: String?, open: suspend (timeoutMs: Long) -> ByteStream): HelloAnswer {
        val challenge = B64.encode(randomBytes(16))
        val answer = withTimeoutOrNull(4_000) { Http.exchange(open(4_000), "GET", "/hello?c=$challenge", route) } ?: throw HostError.Unreachable("$route didn't answer.")
        if (answer.status != 200) throw HostError.Unreachable("$route answered ${answer.status}.")
        val m = json(answer.body.decodeToString()).obj() ?: throw HostError.BadAnswer()
        val sig = B64.decode(m.str("sig").orEmpty()) ?: throw HostError.BadAnswer()
        if (m.str("hostId") != hostId) throw HostError.NotThisHost()
        if (hostPub != null && !verifyEd25519(B64.decode(hostPub) ?: throw HostError.NotThisHost(), Wire.join(Wire.HOST_PROOF, hostId, challenge), sig)) throw HostError.NotThisHost()
        val date = answer.head["date"]?.let { runCatching { SimpleDateFormat("EEE, dd MMM yyyy HH:mm:ss zzz", Locale.US).apply { timeZone = TimeZone.getTimeZone("GMT") }.parse(it) }.getOrNull() }
        return HelloAnswer(m.str("contract"), date?.let { it.time - System.currentTimeMillis() } ?: 0)
    }
}

/** The four `Aftermath-*` headers of a signed request, by the host's clock. */
fun signedHeaders(key: DeviceKey, hostId: String, deviceId: String, method: String, path: String, clockOffsetMs: Long, nonce: ByteArray = randomBytes(16), now: Long = System.currentTimeMillis()): Map<String, String> {
    val ts = (now + clockOffsetMs).toString()
    val n = B64.encode(nonce)
    val sig = key.sign(Wire.join(Wire.REQUEST_SIG, hostId, method, path, ts, n))
    return mapOf("Aftermath-Device" to deviceId, "Aftermath-Ts" to ts, "Aftermath-Nonce" to n, "Aftermath-Sig" to B64.encode(sig))
}

sealed interface Link {
    data object Connecting : Link
    data class Connected(val route: String) : Link
    /** Trying again; why the last try failed. */
    data class Unreachable(val why: String) : Link
    data class UpdateNeeded(val why: String) : Link
    data object Unpaired : Link
    data object Stopped : Link
}

/** How much a connection may cost: on screen, watched in the background, or wanted by nobody. */
enum class Pace { ACTIVE, QUIET, PAUSED }

/**
 * One computer's connection: dials its addresses a moment apart, the relay last, keeps the first that
 * answers and proves itself, and dials again when it ends. The first connection registers this phone's Noise
 * key (the one signed plain request); from then on every connection is encrypted or fails.
 */
class HostConnection(
    host: PairedHost,
    private val key: DeviceKey,
    private val store: HostStore,
    /** Tickets for the relay; null when signed out. */
    private val tickets: (suspend (String) -> RelayTicket?)?,
    private val dialer: Dialer = dialerWith(host.hostId, tickets),
) {
    @Volatile var host: PairedHost = host
        private set
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val links = MutableStateFlow<Link>(Link.Stopped)
    val link: StateFlow<Link> = links.asStateFlow()
    private val current = MutableStateFlow<RpcClient?>(null)
    private val nudge = Channel<Unit>(Channel.CONFLATED)
    private var running: Job? = null
    private val pace = MutableStateFlow(Pace.ACTIVE)

    /** Paused, it ends its connection and dials no more until it is wanted again. */
    fun pace(next: Pace) {
        pace.value = next
    }

    @Synchronized
    fun start() {
        if (running == null) running = scope.launch {
            pace.map { it == Pace.PAUSED }.distinctUntilChanged().collectLatest { paused -> if (paused) links.value = Link.Connecting else run() }
        }
    }

    fun stop() {
        current.value?.close()
        scope.cancel()
        links.value = Link.Stopped
    }

    /** The app came back, the network changed, or the person asked: no waiting; a dead socket goes. */
    fun checkNow() {
        val client = current.value
        if (client == null) nudge.trySend(Unit)
        else scope.launch { if (withTimeoutOrNull(3_000) { runCatching { client.call("GetHostInfo") } } == null) client.close() }
    }

    private suspend fun run() {
        var failures = 0
        while (true) {
            if (links.value !is Link.Unreachable && links.value !is Link.UpdateNeeded) links.value = Link.Connecting
            val began: Long
            try {
                val (client, route) = dialAny()
                current.value = client
                links.value = Link.Connected(route)
                began = System.nanoTime()
                try {
                    client.awaitClosed()
                } finally {
                    client.close()
                    current.value = null
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: HostError.Unpaired) {
                links.value = Link.Unpaired
                return
            } catch (e: Exception) {
                links.value = if (e is HostError.UpdateNeeded) Link.UpdateNeeded(e.message!!) else Link.Unreachable((e as? HostError)?.message ?: "Can't reach ${host.hostName}.")
                wait(if (e is HostError.UpdateNeeded) 30_000 else backoff(failures++))
                continue
            }
            // A link that dropped at once is not dialed again at once.
            if (System.nanoTime() - began < 2_000_000_000) wait(backoff(failures++)) else failures = 0
        }
    }

    private fun backoff(failures: Int) = (minOf(if (pace.value == Pace.QUIET) 600_000.0 else 10_000.0, 500.0 * (1 shl minOf(failures, 11))) * Random.nextDouble(0.8, 1.2)).toLong()
    private suspend fun wait(ms: Long) = withTimeoutOrNull(ms) { nudge.receive() }

    private fun keep(change: PairedHost.() -> PairedHost) {
        val next = host.change()
        if (next == host) return
        host = next
        store.update(next)
    }

    /** The routes side by side; the first that opens wins, and a relay waits a moment for a direct one. */
    private suspend fun dialAny(): Pair<RpcClient, String> = coroutineScope {
        val direct = (listOfNotNull(host.lastGoodRoute) + host.routes).distinct()
        val relay = tickets != null && host.noisePub != null
        // The first connection registers a key: one address at a time.
        val oneByOne = host.noisePub == null
        val results = Channel<Pair<String, Result<RpcClient>>>(Channel.UNLIMITED)
        val won = CompletableDeferred<Unit>()
        val jobs = mutableListOf<Job>()
        fun launchDial(route: String, after: Long, first: Job? = null) {
            jobs += launch {
                first?.join() ?: delay(after)
                val r = runCatching { dial(route) }
                // Opened after the choice was made, or as it was cancelled.
                withContext(NonCancellable) { if (won.isCompleted) r.getOrNull()?.close() else results.send(route to r) }
            }
        }
        direct.forEachIndexed { i, route -> launchDial(route, i * 250L, if (oneByOne && i > 0) jobs.last() else null) }
        if (relay) launchDial(RELAY_ROUTE, if (direct.isEmpty()) 0 else 1_200)
        var last: Throwable = HostError.Unreachable(if (tickets == null) "No address for ${host.hostName}." else "Can't reach ${host.hostName}.")
        var held: Pair<RpcClient, String>? = null
        try {
            repeat(jobs.size) {
                val next = if (held == null) results.receive() else withTimeoutOrNull(500) { results.receive() } ?: return@repeat
                val (route, result) = next
                val client = result.getOrNull()
                if (client != null) {
                    if (route != RELAY_ROUTE) {
                        held?.first?.close()
                        held = client to route
                        keep { copy(lastGoodRoute = route) }
                        return@coroutineScope held
                    }
                    held = client to route
                } else {
                    val e = result.exceptionOrNull()!!
                    if (e is HostError.Unpaired || e is HostError.UpdateNeeded) throw e
                    last = e
                }
            }
            held ?: throw last
        } catch (e: Throwable) {
            held?.first?.close()
            throw e
        } finally {
            won.complete(Unit)
            jobs.forEach { it.cancel() }
            while (true) (results.tryReceive().getOrNull() ?: break).second.getOrNull()?.close()
        }
    }

    private suspend fun dial(route: String): RpcClient {
        val fresh = host.noisePub == null
        if (fresh) {
            if (route == RELAY_ROUTE || host.account != null) throw HostError.Unreachable("${host.hostName} isn't reachable away from its network yet.")
            register(route)
        }
        try {
            return open(route)
        } catch (e: NoiseRefused) {
            // It no longer knows this phone's key: registered again once, never over the relay or for an account's host.
            if (fresh || route == RELAY_ROUTE || host.account != null) throw HostError.Unreachable("${host.hostName} didn't accept this phone.")
            register(route)
            try {
                return open(route)
            } catch (e: NoiseRefused) {
                throw HostError.Unreachable("${host.hostName} refused the encrypted connection.")
            }
        }
    }

    private suspend fun secure(route: String, timeoutMs: Long): ByteStream {
        val rs = B64.decode(host.noisePub.orEmpty()) ?: throw HostError.BadAnswer()
        // An account's host admitted one key: a new one would never be let in.
        val s = if (host.account == null) store.noiseStatic(host.hostId) else store.existingStatic(host.hostId) ?: throw HostError.Unreachable("Remove ${host.hostName} here, then connect to it again.")
        return NoiseStream.open(dialer.connect(route, timeoutMs), host.hostId, s, rs, timeoutMs = timeoutMs).first
    }

    private suspend fun open(route: String): RpcClient {
        val hello = Hello.check(route, host.hostId, host.hostPub.ifEmpty { null }) { secure(route, it) }
        Contract.require(hello.contract, host.hostName)
        val headers = signedHeaders(key, host.hostId, host.deviceId, "GET", "/rpc", hello.clockOffsetMs)
        val socket = try {
            withTimeoutOrNull(8_000) { StreamSocket.open(secure(route, 8_000), "/rpc", route, headers) } ?: throw HostError.Unreachable("$route didn't answer.")
        } catch (e: SocketRefused) {
            throw if (e.refusal == Wire.REFUSAL_UNPAIRED) HostError.Unpaired() else HostError.Unreachable("$route answered ${e.status}.")
        }
        val client = RpcClient(socket) { pace.value == Pace.QUIET }
        client.start()
        try {
            val info = withTimeoutOrNull(8_000) { client.call("GetHostInfo") }.obj() ?: throw HostError.Unreachable("$route didn't answer.")
            Contract.require(info.str("contract"), host.hostName)
            info.str("hostName")?.takeIf { it.isNotEmpty() }?.let { name -> keep { copy(hostName = name) } }
        } catch (e: Throwable) {
            client.close()
            throw e
        }
        // The addresses it has beyond this network, for later.
        scope.launch {
            val more = runCatching { client.call("GetHostRoutes") }.getOrNull().arr() ?: return@launch
            val routes = more.mapNotNull { r -> r.obj()?.let { "${it.str("address") ?: return@let null}:${it.int("port") ?: return@let null}" } }
            keep { copy(routes = (this.routes + routes).distinct()) }
        }
        return client
    }

    /** The one signed plain request: this phone's Noise key, for the host's, checked against its pinned key. */
    private suspend fun register(route: String) {
        val hello = Hello.check(route, host.hostId, host.hostPub) { dialer.connect(route, it) }
        Contract.require(hello.contract, host.hostName)
        val s = store.noiseStatic(host.hostId)
        val pub = B64.encode(s.pub)
        val body = buildJsonObject {
            put("pub", pub)
            put("sig", B64.encode(key.sign(Wire.join(Wire.NOISE_KEY, host.deviceId, pub))))
        }.toString().toByteArray()
        val headers = signedHeaders(key, host.hostId, host.deviceId, "POST", "/noise-key", hello.clockOffsetMs) + ("Content-Type" to "application/json")
        val answer = withTimeoutOrNull(8_000) { Http.exchange(dialer.connect(route, 8_000), "POST", "/noise-key", route, headers, body) } ?: throw HostError.Unreachable("$route didn't answer.")
        when {
            answer.status == 200 -> {
                val m = json(answer.body.decodeToString()).obj()
                val theirs = m?.str("pub").orEmpty()
                val sig = B64.decode(m?.str("sig").orEmpty()) ?: throw HostError.NotThisHost()
                if (B64.decode(theirs)?.size != 32 || !verifyEd25519(B64.decode(host.hostPub)!!, Wire.join(Wire.NOISE_KEY, host.hostId, theirs), sig)) throw HostError.NotThisHost()
                keep { copy(noisePub = theirs) }
            }
            answer.status == 401 && answer.head[Wire.HEADER_REFUSAL] == Wire.REFUSAL_UNPAIRED -> throw HostError.Unpaired()
            answer.status == 409 -> {
                store.forgetStatic(host.hostId)
                throw HostError.Unreachable("$route refused this phone's key.")
            }
            // Never on in plain: anyone on the network could force that.
            answer.status == 404 -> throw HostError.UpdateNeeded(app = false, host.hostName)
            else -> throw HostError.Unreachable("$route answered ${answer.status}.")
        }
    }

    /** Runs a call on the live connection. */
    suspend fun call(tag: String, payload: JsonObject = JsonObject(emptyMap())): JsonElement? = (current.value ?: throw RpcFailure.disconnected()).call(tag, payload)

    /** Follows a stream across connections; `payload` is asked for each time. Ends only when cancelled, or by a refusal. */
    suspend fun follow(tag: String, payload: () -> JsonObject = { JsonObject(emptyMap()) }, apply: suspend (List<JsonElement>) -> Unit) {
        current.collectLatest { client ->
            if (client == null) return@collectLatest
            try {
                client.stream(tag, payload()).collect { apply(it) }
            } catch (e: RpcFailure) {
                if (e.tag != RpcFailure.DISCONNECTED) throw e
            }
        }
    }

    suspend fun awaitConnected(timeoutMs: Long): Boolean = withTimeoutOrNull(timeoutMs) { current.first { it != null } } != null

    /** Ends this phone on the computer (`POST /unpair`); false when no address took it. */
    suspend fun unpair(): Boolean {
        val routes = listOfNotNull((link.value as? Link.Connected)?.route, host.lastGoodRoute) + host.routes + listOfNotNull(RELAY_ROUTE.takeIf { tickets != null })
        for (route in routes.distinct()) {
            val done = runCatching {
                val hello = Hello.check(route, host.hostId, host.hostPub.ifEmpty { null }) { secure(route, it) }
                val headers = signedHeaders(key, host.hostId, host.deviceId, "POST", "/unpair", hello.clockOffsetMs)
                val a = Http.exchange(secure(route, 8_000), "POST", "/unpair", route, headers, ByteArray(0))
                a.status in 200..299 || (a.status == 401 && a.head[Wire.HEADER_REFUSAL] == Wire.REFUSAL_UNPAIRED)
            }.getOrDefault(false)
            if (done) return true
        }
        return false
    }
}
