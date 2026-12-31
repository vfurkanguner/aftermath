package co.getaftermath.core

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import java.time.Instant
import java.time.OffsetDateTime

// The thread list, as the desktop's sidebar and the iPhone's Threads tab order it.

fun instant(text: String?): Instant? = text?.let { runCatching { OffsetDateTime.parse(it).toInstant() }.getOrNull() }

/** How work is going: each has one shape and one colour everywhere. */
enum class WorkState { WORKING, NEEDS_YOU, FAILED, QUIET }

data class Project(val id: String, val name: String, val general: Boolean) {
    /** Its name in the list; "general" holds the threads without a project. */
    val label get() = if (general) "Daily threads" else name
}

data class ThreadSummary(
    val id: String,
    val projectId: String,
    val title: String,
    val state: WorkState,
    val updatedAt: Instant?,
    val createdAt: Instant?,
    val pinned: Boolean,
    val position: Long,
    val parentId: String?,
    val branch: String?,
    /** Messages that wait for the running turn. */
    val queued: List<Queued>,
    val permissionMode: String?,
    /** The bot whose one conversation this is: it is listed with the bots. */
    val bot: String? = null,
    val waiting: Waiting? = null,
    /** Whoever holds this phone answers it. False: a bot of someone else's waits for its owner. */
    val mine: Boolean = true,
    /** Nothing was said in it yet. */
    val empty: Boolean = false,
) {
    companion object {
        fun of(o: JsonObject): ThreadSummary? {
            if (o.bool("hidden") == true) return null
            return ThreadSummary(
                id = o.str("id") ?: return null,
                projectId = o.str("projectId") ?: return null,
                title = o.str("title").orEmpty(),
                state = when (o.str("status")) {
                    "awaiting-approval" -> WorkState.NEEDS_YOU
                    "running" -> WorkState.WORKING
                    else -> if (o.bool("lastTurnErrored") == true) WorkState.FAILED else WorkState.QUIET
                },
                updatedAt = instant(o.str("updatedAt")),
                createdAt = instant(o.str("createdAt")),
                pinned = o.str("pinnedAt") != null,
                position = o.int("position") ?: 0,
                parentId = o.str("parentThreadId"),
                branch = o["worktree"].obj()?.str("branch"),
                queued = o.items("queue").mapNotNull { Queued(it.str("id") ?: return@mapNotNull null, it.str("text").orEmpty()) },
                permissionMode = o.str("permissionMode"),
                bot = o.str("bot"),
                waiting = o["waiting"].obj()?.let { Waiting(it.str("text").orEmpty(), it.str("by")) },
                empty = o.int("lastSeq") == 0L,
            )
        }
    }
}

/** What it asks, in a few words; `by`: someone a bot is shared with wants it. */
data class Waiting(val text: String, val by: String?)

data class Queued(val id: String, val text: String)

/** A thread with those it started; `state` speaks for all of them. */
data class ThreadNode(val thread: ThreadSummary, val project: Project, val children: List<ThreadNode>) {
    val state: WorkState = (listOf(thread.state) + children.map { it.state }).let { all ->
        when {
            WorkState.NEEDS_YOU in all -> WorkState.NEEDS_YOU
            thread.state == WorkState.FAILED -> WorkState.FAILED
            WorkState.WORKING in all -> WorkState.WORKING
            else -> thread.state
        }
    }
    val latest: Instant = (listOf(thread.updatedAt) + children.map { it.latest }).filterNotNull().maxOrNull() ?: Instant.EPOCH

    fun matches(query: String) = thread.title.contains(query, ignoreCase = true) || project.label.contains(query, ignoreCase = true)
}

/** `id` is its own: two projects may have one name. */
data class ThreadSection(val title: String, val nodes: List<ThreadNode>, val pinned: Boolean = false, val id: String = title)

/** `WatchWorkspace`'s snapshot. */
class Workspace(val nodes: List<ThreadNode>, val projects: List<Project>, /** The bots' conversations: not in the list. */ private val talks: List<ThreadNode> = emptyList()) {
    private val byId: Map<String, ThreadNode> = HashMap<String, ThreadNode>().also { all ->
        fun add(n: ThreadNode) {
            all[n.thread.id] = n
            n.children.forEach(::add)
        }
        nodes.forEach(::add)
        talks.forEach(::add)
    }
    val threads: Collection<ThreadNode> get() = byId.values
    val waiting: Int get() = threads.count { it.thread.state == WorkState.NEEDS_YOU && it.thread.mine }

    fun find(id: String): ThreadNode? = byId[id]

    fun sections(query: String = "", byProject: Boolean = false): List<ThreadSection> {
        val q = query.trim()
        if (q.isNotEmpty()) return listOf(ThreadSection("Threads", threads.filter { it.thread.bot == null && it.matches(q) }.sortedByDescending { it.latest })).filter { it.nodes.isNotEmpty() }
        if (byProject) return nodes.groupBy { it.project }.map { (p, n) -> ThreadSection(p.label, n, id = p.id) }
        val (pinned, rest) = nodes.partition { it.thread.pinned }
        return listOf(ThreadSection("Pinned", pinned.sortedBy { it.thread.position }, pinned = true), ThreadSection("Threads", rest)).filter { it.nodes.isNotEmpty() }
    }

    companion object {
        val EMPTY = Workspace(emptyList(), emptyList())

        /** `owner`: this phone is the computer's owner's. */
        fun of(value: JsonElement, owner: Boolean = true): Workspace {
            val projects = LinkedHashMap<String, Project>()
            val everything = ArrayList<ThreadSummary>()
            for (entry in value.obj()?.items("projects").orEmpty()) {
                val p = entry["project"].obj() ?: continue
                val id = p.str("id") ?: continue
                projects[id] = Project(id, p.str("name").orEmpty(), p.str("kind") == "general")
                entry.items("threads").mapNotNullTo(everything, ThreadSummary::of)
            }
            val (bots, threads) = everything.partition { it.bot != null }
            val ids = threads.mapTo(HashSet()) { it.id }
            val under = threads.filter { it.parentId != null && it.parentId != it.id && it.parentId in ids }.groupBy { it.parentId }
            val placed = HashSet<String>()
            fun node(t: ThreadSummary): ThreadNode? {
                val project = projects[t.projectId] ?: return null
                if (!placed.add(t.id)) return null
                return ThreadNode(t, project, under[t.id].orEmpty().sortedBy { it.createdAt ?: Instant.EPOCH }.mapNotNull(::node))
            }
            val roots = threads.filter { it.parentId == null || it.parentId == it.id || it.parentId !in ids }.mapNotNull(::node)
            // Threads that name each other as their starter would vanish otherwise.
            val all = roots + threads.filter { it.id !in placed }.mapNotNull(::node)
            val rank = { n: ThreadNode -> if (n.state == WorkState.NEEDS_YOU) 0 else if (n.state == WorkState.WORKING) 1 else 2 }
            return Workspace(all.sortedWith(compareBy(rank).thenByDescending { it.latest }), projects.values.toList(), bots.mapNotNull { t -> projects[t.projectId]?.let { ThreadNode(t.copy(mine = owner), it, emptyList()) } })
        }
    }
}
