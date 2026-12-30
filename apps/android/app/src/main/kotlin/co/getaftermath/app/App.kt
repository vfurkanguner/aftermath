package co.getaftermath.app

import android.app.Application
import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.os.Build
import android.provider.Settings
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import androidx.core.content.edit
import co.getaftermath.core.Account
import co.getaftermath.core.AccountError
import co.getaftermath.core.B64
import co.getaftermath.core.Bot
import co.getaftermath.core.DeviceKey
import co.getaftermath.core.HostConnection
import co.getaftermath.core.HostStore
import co.getaftermath.core.JcaDeviceKey
import co.getaftermath.core.Link
import co.getaftermath.core.Pace
import co.getaftermath.core.RpcFailure
import co.getaftermath.core.SecretStore
import co.getaftermath.core.StartOptions
import co.getaftermath.core.ThreadView
import co.getaftermath.core.Workspace
import co.getaftermath.core.arr
import co.getaftermath.core.obj
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.channelFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.conflate
import kotlinx.coroutines.launch
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.security.KeyPair
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.spec.ECGenParameterSpec
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

open class App : Application() {
    lateinit var model: AppModel
        private set

    override fun onCreate() {
        super.onCreate()
        model = makeModel()
        WatchService.sync(this)
    }

    /** The tests have no Keystore. */
    protected open fun makeModel() = AppModel(this)
}

val Context.model: AppModel get() = (applicationContext as App).model

/** Keys made in the Android Keystore; they never leave it. */
private object Keys {
    private const val STORE = "AndroidKeyStore"
    private const val DEVICE = "aftermath.device"
    private const val SECRETS = "aftermath.secrets"
    private val keys = KeyStore.getInstance(STORE).apply { load(null) }

    fun device(): DeviceKey {
        val entry = keys.getEntry(DEVICE, null) as? KeyStore.PrivateKeyEntry
        val pair = entry?.let { KeyPair(it.certificate.publicKey, it.privateKey) } ?: KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, STORE).run {
            initialize(KeyGenParameterSpec.Builder(DEVICE, KeyProperties.PURPOSE_SIGN).setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1")).setDigests(KeyProperties.DIGEST_SHA256).build())
            generateKeyPair()
        }
        return JcaDeviceKey(pair)
    }

    fun secrets(): SecretKey = keys.getKey(SECRETS, null) as? SecretKey ?: KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, STORE).run {
        init(KeyGenParameterSpec.Builder(SECRETS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT).setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build())
        generateKey()
    }
}

/** Preferences whose values are sealed with a Keystore key. */
private class SealedStore(context: Context) : SecretStore {
    private val prefs = context.getSharedPreferences("secrets", Context.MODE_PRIVATE)
    private val key by lazy { Keys.secrets() }

    override fun get(name: String): ByteArray? {
        val sealed = prefs.getString(name, null)?.let(B64::decode) ?: return null
        return runCatching {
            Cipher.getInstance("AES/GCM/NoPadding").run {
                init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, sealed, 0, IV))
                updateAAD(name.toByteArray())
                doFinal(sealed, IV, sealed.size - IV)
            }
        }.getOrNull()
    }

    override fun set(name: String, value: ByteArray?) {
        val sealed = value?.let {
            Cipher.getInstance("AES/GCM/NoPadding").run {
                init(Cipher.ENCRYPT_MODE, key)
                updateAAD(name.toByteArray())
                B64.encode(iv + doFinal(it))
            }
        }
        // Written before going on: a key the computer already knows must not be lost.
        prefs.edit(commit = true) { if (sealed == null) remove(name) else putString(name, sealed) }
    }

    private companion object {
        const val IV = 12
    }
}

/** One computer, connected while anything needs it. */
class Computer(val connection: HostConnection, val relayed: Boolean, parent: CoroutineScope) {
    val id: String = connection.host.hostId
    val name: String get() = connection.host.hostName
    val link: StateFlow<Link> = connection.link
    /** Null until its first list came. */
    val workspace = MutableStateFlow<Workspace?>(null)
    /** Its bots, or those shared with this person; null: it has none to give. */
    val bots = MutableStateFlow<List<Bot>?>(null)
    /** The owner makes and changes them. */
    val owner: Boolean get() = connection.host.owner
    val scope = CoroutineScope(parent.coroutineContext + Job(parent.coroutineContext[Job]))

    init {
        connection.start()
        scope.launch {
            while (true) {
                // Refused only as a removed phone or a changed grant: asked again, slowly.
                quietly { connection.follow("WatchWorkspace") { workspace.value = Workspace.of(it.last(), connection.host.owner) } }
                delay(5_000)
            }
        }
        scope.launch {
            while (true) {
                // A computer from before the bots refuses it: there are none then.
                quietly { connection.follow("WatchBots") { all -> bots.value = all.last().arr()?.mapNotNull(Bot::of).orEmpty() } }
                delay(30_000)
            }
        }
    }

    /** A thread as it goes on, from its start. Ends with an error when the computer refuses it. */
    fun thread(threadId: String): Flow<ThreadView> = channelFlow {
        var view = ThreadView()
        connection.follow("SubscribeThread", { buildJsonObject { put("threadId", threadId); put("afterSeq", view.lastSeq) } }) {
            view = view.fold(it)
            send(view)
        }
    }.conflate()

    suspend fun startOptions(): StartOptions = StartOptions.of(connection.call("GetNewChatOptions").obj() ?: buildJsonObject { })

    fun close() {
        connection.stop()
        scope.cancel()
    }
}

suspend fun quietly(run: suspend () -> Unit) {
    try {
        run()
    } catch (_: RpcFailure) {
    }
}

/** What the screens and the notification service share: the computers, the account, a few choices. */
class AppModel(private val app: Application, secrets: SecretStore = SealedStore(app), key: () -> DeviceKey = Keys::device) {
    val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    val deviceKey by lazy(key)
    val hosts = HostStore(secrets)
    val account = Account(secrets)
    private val prefs = app.getSharedPreferences("choices", Context.MODE_PRIVATE)

    val computers = MutableStateFlow<List<Computer>>(emptyList())
    private val chosen = MutableStateFlow(prefs.getString(COMPUTER, null))
    /** The computer the Threads tab shows. */
    val current: Flow<Computer?> = combine(computers, chosen) { all, id -> all.firstOrNull { it.id == id } ?: all.firstOrNull() }
    val watching = MutableStateFlow(prefs.getBoolean(WATCH, false))
    /** What a link or a notification asked to open; taken by the screen. */
    val opened = MutableStateFlow<Target?>(null)
    /** A line that says what went wrong, until it is read. */
    val message = MutableStateFlow<String?>(null)
    /** On screen: nothing is notified of the thread that is being read. */
    var reading: String? = null

    sealed interface Target {
        data class Pair(val link: String) : Target
        data class Thread(val computerId: String, val threadId: String) : Target
    }

    init {
        scope.launch {
            combine(hosts.hosts, account.session) { h, s -> h to (s != null) }.collect { (list, signedIn) ->
                val old = computers.value.associateBy { it.id }
                val next = list.map { h ->
                    val c = old[h.hostId]
                    // The same pairing, and the relay as it was: its connection goes on.
                    c?.takeIf { it.connection.host.deviceId == h.deviceId && it.relayed == signedIn } ?: Computer(HostConnection(h, deviceKey, hosts, if (signedIn) account::ticket else null).also { it.pace(pace()) }, signedIn, scope)
                }
                old.values.filter { it !in next }.forEach { it.close() }
                computers.value = next
            }
        }
        app.getSystemService(ConnectivityManager::class.java).registerDefaultNetworkCallback(object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) = checkNow()
        })
    }

    private var visible = false
    private var leaving: Job? = null
    private fun pace() = if (visible) Pace.ACTIVE else if (watching.value) Pace.QUIET else Pace.PAUSED
    private fun repace() = computers.value.forEach { it.connection.pace(pace()) }

    /** Off the screen, connections go quiet, or end when nothing is watched; not for a moment in another app. */
    fun shown(on: Boolean) {
        leaving?.cancel()
        if (on) {
            visible = true
            repace()
            checkNow()
        } else leaving = scope.launch {
            delay(LEAVE_MS)
            visible = false
            repace()
        }
    }

    fun checkNow() = computers.value.forEach { it.connection.checkNow() }

    val deviceName: String get() = Settings.Global.getString(app.contentResolver, Settings.Global.DEVICE_NAME)?.trim()?.ifEmpty { null } ?: Build.MODEL

    fun choose(computer: Computer) {
        chosen.value = computer.id
        prefs.edit { putString(COMPUTER, computer.id) }
    }

    fun watch(on: Boolean) {
        watching.value = on
        prefs.edit { putBoolean(WATCH, on) }
        repace()
        WatchService.sync(app)
    }

    /** Runs a call the person asked for; what went wrong is shown. */
    fun act(run: suspend () -> Unit): Job = scope.launch {
        try {
            run()
        } catch (e: kotlinx.coroutines.CancellationException) {
            throw e
        } catch (e: Exception) {
            message.value = e.message ?: "Something went wrong."
        }
    }

    /** Forgotten here; the computer is told when it can be reached. */
    fun remove(computer: Computer) = act {
        val told = computer.connection.unpair()
        hosts.remove(computer.id)
        if (!told) message.value = "Removed here. Remove this phone on ${computer.name} too."
    }

    fun signOut() = act {
        val joined = hosts.hosts.value.filter { it.account != null }
        account.signOut()
        joined.forEach { hosts.remove(it.hostId) }
    }

    fun handle(link: String) {
        if (link.startsWith("aftermath://pair")) opened.value = Target.Pair(link)
        else if (link.startsWith(Account.REDIRECT)) act {
            try {
                account.finish(link)
            } catch (e: AccountError) {
                message.value = e.message
            }
        }
    }

    private companion object {
        const val COMPUTER = "computer"
        const val WATCH = "watch"
        const val LEAVE_MS = 15_000L
    }
}
