package co.getaftermath.core

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

// Starting a thread, with the computer's own defaults (`GetNewChatOptions`), as the iPhone's new thread sheet.

data class Model(val id: String, val label: String)
data class Agent(val id: String, val label: String, val models: List<Model>, val accountId: String?, val needsLogin: Boolean)

class StartOptions(val agents: List<Agent>, val agent: String, val model: String, val mode: String, val worktree: Boolean) {
    companion object {
        fun of(o: JsonObject): StartOptions {
            val accounts = o.items("accounts")
            val agents = o.items("agents").mapNotNull { a ->
                val id = a.str("id") ?: return@mapNotNull null
                val mine = accounts.filter { it.str("kind") == id }
                val account = mine.firstOrNull { it.bool("isDefault") == true } ?: mine.firstOrNull()
                val models = a.items("models").mapNotNull { Model(it.str("id") ?: return@mapNotNull null, it.str("label") ?: it.str("id")!!) }
                Agent(id, a.str("label") ?: id, models, account?.str("id"), account?.str("status") == "needs-login")
            }
            val d = o["defaults"].obj()
            val agent = agents.firstOrNull { it.id == d?.str("agent") } ?: agents.firstOrNull()
            val model = agent?.models?.firstOrNull { it.id == d?.str("model") } ?: agent?.models?.firstOrNull()
            return StartOptions(agents, agent?.id ?: "claude", model?.id ?: "default", d?.str("permissionMode")?.takeIf { it in listOf("auto", "ask", "plan") } ?: "auto", d?.bool("worktree") ?: false)
        }
    }
}

object Start {
    private const val TITLE_MAX = 60

    fun title(text: String): String = text.lineSequence().map { it.replace(Regex("[ \t]+"), " ").trim() }.firstOrNull { it.isNotEmpty() }?.let {
        // Never half of a character.
        if (it.length > TITLE_MAX && it[TITLE_MAX - 1].isHighSurrogate()) it.take(TITLE_MAX - 1) else it.take(TITLE_MAX)
    } ?: "New thread"

    /** Makes the thread and sends its first message. A message that did not go is given back: the thread is there. */
    suspend fun thread(host: HostConnection, text: String, projectId: String?, options: StartOptions, agent: Agent, model: String): Pair<String, String?> {
        val made = host.call("CreateThread", buildJsonObject {
            put("agent", agent.id)
            put("model", model)
            put("permissionMode", options.mode)
            put("title", title(text))
            projectId?.let { put("projectId", it) }
            agent.accountId?.let { put("accountId", it) }
            if (options.worktree && projectId != null) put("worktree", true)
        })
        val id = made.obj()?.str("id") ?: throw HostError.BadAnswer()
        return try {
            Steer.send(host, id, text, busy = false)
            id to null
        } catch (e: RpcFailure) {
            id to text
        }
    }
}

/** A thread that began to wait, finished or failed since the last look. */
data class Notice(val thread: ThreadSummary, val state: WorkState)

/** What to tell the person between two snapshots; nothing for a thread seen for the first time, except one that waits. */
fun notices(before: Workspace?, now: Workspace): List<Notice> = now.threads.mapNotNull { n ->
    val was = before?.find(n.thread.id)?.thread?.state
    val state = n.thread.state
    when {
        state == was || state == WorkState.WORKING -> null
        state == WorkState.NEEDS_YOU && !n.thread.mine -> null
        state == WorkState.NEEDS_YOU -> Notice(n.thread, state)
        was == WorkState.WORKING || was == WorkState.NEEDS_YOU -> Notice(n.thread, state)
        else -> null
    }
}
