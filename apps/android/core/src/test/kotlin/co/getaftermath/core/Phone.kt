package co.getaftermath.core

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * The app's core as a program, for `e2e/android-core.spec.ts`: a line in is a command, a line out its answer.
 * It holds one pairing and one thread, as the app's screens would.
 */
fun main(): Unit = runBlocking {
    val scope = CoroutineScope(Dispatchers.Default)
    val key = JcaDeviceKey(JcaDeviceKey.generate())
    val secrets = MemoryStore()
    val hosts = HostStore(secrets)
    var pairing: PairingSession? = null
    var link: HostConnection? = null
    var workspace = Workspace.EMPTY
    val views = java.util.concurrent.ConcurrentHashMap<String, ThreadView>()

    fun connect() {
        val c = HostConnection(hosts.hosts.value.single(), key, hosts, tickets = null)
        link = c
        c.start()
        scope.launch { c.follow("WatchWorkspace") { workspace = Workspace.of(it.last()) } }
    }

    while (true) {
        val line = readlnOrNull() ?: break
        val (command, rest) = line.substringBefore(' ') to line.substringAfter(' ', "")
        val answer = runCatching {
            val c = link
            when (command) {
                "pair" -> PairingSession(PairLink.parse(rest)!!, key, "E2E Android", "0.0.0-e2e").also { pairing = it }.reachCode()
                "match" -> pairing!!.confirm().let {
                    hosts.save(it)
                    connect()
                    if (it.owner) "owner" else "person"
                }
                "link" -> when (val l = withTimeoutOrNull(8_000) { c!!.link.first { it is Link.Connected || it is Link.Unpaired } } ?: c!!.link.value) {
                    is Link.Connected -> "connected ${hosts.hosts.value.single().noisePub != null}"
                    is Link.Unreachable -> "unreachable ${l.why}"
                    else -> l.toString()
                }
                // The app is opened again: what it keeps is enough.
                "again" -> c!!.stop().also { connect() }.let { "ok" }
                "threads" -> workspace.sections().flatMap { it.nodes }.joinToString("|") { "${it.thread.id}=${it.thread.title}=${it.state}" }
                "open" -> {
                    views[rest] = ThreadView()
                    scope.launch { c!!.follow("SubscribeThread", { buildJsonObject { put("threadId", rest); put("afterSeq", views[rest]!!.lastSeq) } }) { views[rest] = views[rest]!!.fold(it) } }
                    "ok"
                }
                "turn" -> views[rest]!!.turns.lastOrNull()?.let { t ->
                    "${t.state}~${t.said}~" + t.blocks().joinToString("~") { b ->
                        when (b) {
                            is Block.Words -> "words ${b.text}"
                            is Block.Work -> "work " + b.steps.joinToString(", ") { it.words().toList().joinToString(" ") }
                            is Block.Ask -> "ask ${b.approval.requestId} ${b.approval.toolName}"
                            is Block.Note -> "note ${b.text}"
                        }
                    }
                } ?: "none"
                "say" -> rest.split(' ', limit = 2).let { (id, text) -> if (Steer.send(c!!, id, text, busy = false)) "waits" else "sent" }
                "decide" -> rest.split(' ').let { (id, request, decision) -> Steer.decide(c!!, id, request, decision) }.let { "ok" }
                // The first choice of every question.
                "answer" -> {
                    val ask = views[rest]!!.turns.last().pending.single { it.isQuestion }
                    Steer.answer(c!!, rest, ask.requestId, ask.questions.associate { it.text to it.answer(it.pick(Picked(), it.choices.first().label))!! })
                    "ok"
                }
                "call" -> c!!.call(rest).toString().take(400)
                "device" -> c!!.host.deviceId
                "unpair" -> c!!.unpair().toString()
                else -> error("unknown command")
            }
        }.getOrElse { "error ${it.message}" }
        println("> ${answer.replace("\n", " ")}")
    }
    Runtime.getRuntime().halt(0)
}
