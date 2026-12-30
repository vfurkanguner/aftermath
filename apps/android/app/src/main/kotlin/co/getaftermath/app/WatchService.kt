package co.getaftermath.app

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.net.Uri
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import co.getaftermath.core.Part
import co.getaftermath.core.Steer
import co.getaftermath.core.ThreadSummary
import co.getaftermath.core.WorkState
import co.getaftermath.core.Workspace
import co.getaftermath.core.about
import co.getaftermath.core.isPlan
import co.getaftermath.core.isQuestion
import co.getaftermath.core.notices
import co.getaftermath.core.questions
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.distinctUntilChangedBy
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.mapNotNull
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

/**
 * "Notifications" in Settings: keeps the computers' connections while the app is closed, and says when a
 * thread needs an answer, finished or failed. The connection is the app's own, so no words pass through
 * Google; Android shows a quiet line while it runs.
 */
class WatchService : Service() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private var watching: Job? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        channels(this)
        val quiet = NotificationCompat.Builder(this, QUIET).setSmallIcon(R.drawable.mark).setContentTitle("Watching your threads").setOngoing(true).setSilent(true).setContentIntent(open(this, null)).build()
        try {
            ServiceCompat.startForeground(this, 1, quiet, if (Build.VERSION.SDK_INT >= 29) ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE else 0)
        } catch (e: IllegalStateException) {
            // Android does not let it start now (from the background): the app starts it when it opens.
            stopSelf()
            return START_NOT_STICKY
        }
        if (watching == null) watching = scope.launch {
            model.computers.collectLatest { all -> all.forEach { c -> launch { watch(c) } } }
        }
        return START_STICKY
    }

    private suspend fun watch(computer: Computer): Unit = coroutineScope {
        var before: Workspace? = null
        val waiting = HashMap<String, Job>()
        computer.workspace.filterNotNull().collect { now ->
            waiting.keys.filter { now.find(it)?.thread?.state != WorkState.NEEDS_YOU }.forEach { waiting.remove(it)?.cancel() }
            for (n in notices(before, now)) {
                if (n.state == WorkState.NEEDS_YOU) waiting[n.thread.id] = launch { asks(computer, n.thread) }
                else tell(computer, n.thread, if (n.state == WorkState.FAILED) "Stopped with an error." else "Finished.")
            }
            // Answered elsewhere, or going on: what was said is old.
            for (n in now.threads) if (before?.find(n.thread.id)?.thread?.state == WorkState.NEEDS_YOU && n.thread.state == WorkState.WORKING) cancel(this@WatchService, n.thread.id)
            before = now
        }
    }

    /** Every request of a thread while it waits: one answered may leave another, and the thread waits on. */
    private suspend fun asks(computer: Computer, thread: ThreadSummary) = coroutineScope {
        val unread = launch {
            delay(8_000)
            tell(computer, thread, "Needs your answer.")
        }
        quietly {
            computer.thread(thread.id).map { it.turns.lastOrNull()?.pending?.firstOrNull() }.distinctUntilChangedBy { it?.requestId }.collectLatest { ask ->
                if (ask == null) return@collectLatest
                // The thread's past comes first, with requests answered since.
                delay(300)
                unread.cancel()
                tell(computer, thread, ask.summary(), ask.takeIf { !it.isQuestion && !it.isPlan })
            }
        }
    }

    private fun tell(computer: Computer, thread: ThreadSummary, text: String, ask: Part.Approval? = null) {
        if (model.reading == thread.id) return
        val b = NotificationCompat.Builder(this, ALERTS).setSmallIcon(R.drawable.mark).setContentTitle(thread.title.ifEmpty { "Aftermath" }).setAutoCancel(true).setContentIntent(open(this, AppModel.Target.Thread(computer.id, thread.id)))
        if (ask != null) {
            // Whoever holds a locked phone may refuse, never allow. An older Android cannot ask for the unlock: the thread opens instead.
            if (Build.VERSION.SDK_INT >= 31) b.addAction(NotificationCompat.Action.Builder(0, "Allow", answer(computer, thread.id, ask, "approve")).setAuthenticationRequired(true).build())
            b.addAction(0, "Don't allow", answer(computer, thread.id, ask, "deny"))
        }
        notify(this, thread.id, b.setContentText(text).setStyle(NotificationCompat.BigTextStyle().bigText(text)).build())
    }

    private fun answer(computer: Computer, threadId: String, ask: Part.Approval, decision: String): PendingIntent {
        // The data makes each one its own: extras alone would share one intent.
        val intent = Intent(this, AnswerReceiver::class.java).setData(Uri.Builder().scheme("aftermath-answer").authority(computer.id).appendPath(threadId).appendPath(ask.requestId).appendPath(decision).build())
        val action = PendingIntent.getBroadcast(this, 0, intent, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        return action
    }

    override fun onDestroy() = scope.cancel()

    companion object {
        private const val QUIET = "watching"
        private const val ALERTS = "threads"

        /** Runs while the choice is on and there is a computer to watch. */
        fun sync(context: Context) {
            val on = context.model.watching.value && context.model.hosts.hosts.value.isNotEmpty()
            val intent = Intent(context, WatchService::class.java)
            if (!on) context.stopService(intent)
            // From the background Android may say no; the next time the app opens it starts.
            else runCatching { ContextCompat.startForegroundService(context, intent) }
        }

        private fun channels(context: Context) = context.getSystemService(NotificationManager::class.java).run {
            createNotificationChannel(NotificationChannel(ALERTS, "Threads", NotificationManager.IMPORTANCE_HIGH))
            createNotificationChannel(NotificationChannel(QUIET, "While watching", NotificationManager.IMPORTANCE_MIN).apply { setShowBadge(false) })
        }

        fun open(context: Context, target: AppModel.Target.Thread?): PendingIntent {
            val intent = Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            if (target != null) intent.setAction(OPEN).setData(Uri.Builder().scheme("aftermath-thread").authority(target.computerId).appendPath(target.threadId).build())
            return PendingIntent.getActivity(context, 0, intent, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        }

        const val OPEN = "co.getaftermath.app.OPEN"

        fun notify(context: Context, tag: String, n: Notification) {
            if (Build.VERSION.SDK_INT >= 33 && ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) return
            context.getSystemService(NotificationManager::class.java).notify(tag, 0, n)
        }

        fun cancel(context: Context, tag: String) = context.getSystemService(NotificationManager::class.java).cancel(tag, 0)

        fun failed(context: Context, computerId: String, threadId: String, why: String) {
            channels(context)
            notify(context, threadId, NotificationCompat.Builder(context, ALERTS).setSmallIcon(R.drawable.mark).setContentTitle("Your answer didn't go").setContentText(why).setAutoCancel(true).setContentIntent(open(context, AppModel.Target.Thread(computerId, threadId))).build())
        }
    }
}

/** What waits, in one line: the question, or what the agent wants to do. */
fun Part.Approval.summary(): String = when {
    isQuestion -> questions.firstOrNull()?.text ?: "Has a question for you."
    isPlan -> "Has a plan for you to read."
    toolName == "Bash" -> "Wants to run ${about(toolName, input)}"
    toolName in listOf("Edit", "Write", "MultiEdit", "NotebookEdit") -> "Wants to change ${about(toolName, input)}"
    else -> "Wants to use ${about(toolName, input)}"
}

/** Allow or Don't allow, pressed on the notification. */
class AnswerReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val uri = intent.data ?: return
        val computerId = uri.authority ?: return
        val (threadId, requestId, decision) = uri.pathSegments.takeIf { it.size == 3 } ?: return
        WatchService.cancel(context, threadId)
        val done = goAsync()
        context.model.scope.launch {
            // A receiver has ten seconds.
            val why = withTimeoutOrNull(8_000) {
                val computer = context.model.computers.mapNotNull { all -> all.firstOrNull { it.id == computerId } }.first()
                if (!computer.connection.awaitConnected(6_000)) return@withTimeoutOrNull "Can't reach ${computer.name}."
                runCatching { Steer.decide(computer.connection, threadId, requestId, decision) }.exceptionOrNull()?.let { it.message ?: "Something went wrong." }.orEmpty()
            } ?: "The computer didn't answer."
            if (why.isNotEmpty()) WatchService.failed(context, computerId, threadId, why)
            done.finish()
        }
    }
}

/** The app's start starts the service (`App.onCreate`). */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) = WatchService.sync(context)
}
