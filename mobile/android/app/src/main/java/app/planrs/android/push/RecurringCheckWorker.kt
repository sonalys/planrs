package app.planrs.android.push

import android.content.Context
import android.webkit.CookieManager
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.OutOfQuotaPolicy
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import app.planrs.android.ServerOriginStore
import app.planrs.android.widget.PendingTaskOp
import app.planrs.android.widget.PendingTaskOpKind
import app.planrs.android.widget.WidgetSnapshot
import app.planrs.android.widget.WidgetSnapshotStore
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.TimeUnit

class RecurringCheckWorker(
    appContext: Context,
    workerParams: WorkerParameters
) : CoroutineWorker(appContext, workerParams) {

    override suspend fun doWork(): Result {
        return syncNow(applicationContext)
    }

    private sealed class FlushOutcome {
        data class Synced(
            val assignedToUser: Boolean = true,
            val nextAssigneeName: String = "",
            val title: String = ""
        ) : FlushOutcome()
        data object Drop : FlushOutcome()
        data object Unauthorized : FlushOutcome()
        data object Retry : FlushOutcome()
    }

    companion object {
        const val RECURRING_REMINDER_TITLE = "Task Reminder"
        private const val PERIODIC_WORK_NAME = "planrs_recurring_periodic"

        suspend fun syncNow(context: Context): Result {
            val origin = ServerOriginStore.getOrigin(context)
            if (origin == null) {
                WidgetSnapshotStore.setSyncing(context, false)
                return Result.success()
            }
            val nowMs = System.currentTimeMillis()
            val schedule = PlanrsPushStore.readRecurringSchedule(context)
            val snapshot = WidgetSnapshotStore.read(context)
            val pendingOps = WidgetSnapshotStore.readPendingOps(context)
            val pendingReads = PlanrsPushStore.readPendingReads(context)
            val items = mergeKnownTasks(schedule?.items.orEmpty(), snapshot)
            val pendingCompletedKeys = pendingOps
                .filter { it.kind == PendingTaskOpKind.COMPLETE }
                .map { it.docId to it.taskId }
                .toHashSet()
            val pendingReadTags = pendingReads
                .mapNotNull { it.dedupKey.takeIf { key -> key.isNotBlank() } }
                .toHashSet()
            val notified = PlanrsPushStore.readNotifiedTags(context, nowMs)
            val dueCandidates = items.filter {
                it.dueAtMs in 1..nowMs &&
                    it.status != "done" &&
                    !pendingCompletedKeys.contains(it.docId to it.taskId) &&
                    !pendingReadTags.contains(it.dedupKey) &&
                    !notified.containsKey(it.dedupKey)
            }

            val cookie = sessionCookieFor(origin)
            if (cookie.isNullOrBlank()) {
                WidgetSnapshotStore.setSyncing(context, false)
                WidgetSnapshotStore.refreshAllWidgets(context)
                return Result.success()
            }

            var flushedCount = 0
            var lastRotatedNextName = ""
            var lastRotatedTitle = ""
            for (op in pendingOps) {
                when (val outcome = flushPendingOp(origin, cookie, op)) {
                    is FlushOutcome.Synced -> {
                        WidgetSnapshotStore.removePendingOp(context, op.docId, op.taskId)
                        if (op.kind == PendingTaskOpKind.COMPLETE && op.dedupKey.isNotEmpty()) {
                            NotificationHelper.dismissByTag(context, op.dedupKey)
                        }
                        if (op.kind == PendingTaskOpKind.COMPLETE && !outcome.assignedToUser && outcome.nextAssigneeName.isNotEmpty()) {
                            lastRotatedNextName = outcome.nextAssigneeName
                            lastRotatedTitle = outcome.title.ifBlank { op.title }
                        }
                        flushedCount += 1
                    }
                    FlushOutcome.Drop -> {
                        WidgetSnapshotStore.removePendingOp(context, op.docId, op.taskId)
                    }
                    FlushOutcome.Unauthorized -> {
                        handleSignedOut(context)
                        return Result.success()
                    }
                    FlushOutcome.Retry -> {
                        notifyOfflineFallback(context, dueCandidates)
                        WidgetSnapshotStore.setSyncing(context, false)
                        WidgetSnapshotStore.refreshAllWidgets(context)
                        scheduleNextDueOneShot(context, items, nowMs)
                        enqueuePendingSync(context)
                        return Result.retry()
                    }
                }
            }

            for (read in pendingReads) {
                when (
                    NotificationHelper.markReadNow(
                        context = context,
                        id = read.id.ifBlank { null },
                        tag = read.dedupKey.ifBlank { null },
                        kind = read.kind.ifBlank { null },
                        title = read.title.ifBlank { null },
                        body = read.body.ifBlank { null },
                        documentId = read.documentId.ifBlank { null },
                        blockId = read.blockId.ifBlank { null },
                        createdAt = read.createdAt.ifBlank { null }
                    )
                ) {
                    NotificationHelper.MarkReadOutcome.SYNCED,
                    NotificationHelper.MarkReadOutcome.DROP -> {
                        PlanrsPushStore.removePendingRead(context, read.id, read.dedupKey)
                    }
                    NotificationHelper.MarkReadOutcome.UNAUTHORIZED -> {
                        handleSignedOut(context)
                        return Result.success()
                    }
                    NotificationHelper.MarkReadOutcome.RETRY -> {
                        notifyOfflineFallback(context, dueCandidates)
                        WidgetSnapshotStore.setSyncing(context, false)
                        WidgetSnapshotStore.refreshAllWidgets(context)
                        scheduleNextDueOneShot(context, items, nowMs)
                        enqueuePendingSync(context)
                        return Result.retry()
                    }
                }
            }

            val fetchStartedAtMs = System.currentTimeMillis()
            val request = Request.Builder()
                .url("$origin/api/push/recurring-tasks?limit=$MAX_FETCH_TASKS")
                .header("Cookie", cookie)
                .get()
                .build()

            try {
                httpClient.newCall(request).execute().use { response ->
                    val rawBody = response.body.string()
                    if (PlanrsApiError.isAcknowledgedUnauthenticated(response.code, rawBody)) {
                        handleSignedOut(context)
                        return Result.success()
                    }
                    if (!response.isSuccessful) {
                        notifyOfflineFallback(context, dueCandidates)
                        WidgetSnapshotStore.setSyncing(context, false)
                        WidgetSnapshotStore.refreshAllWidgets(context)
                        scheduleNextDueOneShot(context, items, nowMs)
                        return Result.retry()
                    }
                    val json = try {
                        JSONObject(rawBody)
                    } catch (_: Exception) {
                        notifyOfflineFallback(context, dueCandidates)
                        WidgetSnapshotStore.setSyncing(context, false)
                        WidgetSnapshotStore.refreshAllWidgets(context)
                        scheduleNextDueOneShot(context, items, nowMs)
                        return Result.retry()
                    }
                    val checkedAtMs = json.optLong("checked_at_ms", nowMs)
                    PlanrsPushStore.setLastVerifySyncAt(context, checkedAtMs)

                    val unread = json.optJSONArray("unread_notifications") ?: JSONArray()
                    val unreadTags = HashSet<String>()
                    for (i in 0 until unread.length()) {
                        val item = unread.optJSONObject(i) ?: continue
                        val tag = item.optString("tag", "")
                        if (tag.isBlank()) continue
                        unreadTags.add(tag)
                        NotificationHelper.showNotification(
                            context = context,
                            title = item.optString("title", "planrs"),
                            body = item.optString("body", ""),
                            tag = tag,
                            url = item.optString("url", "/#/notifications"),
                            id = item.optString("id", "").takeIf { it.isNotBlank() },
                            kind = item.optString("kind", "automation").takeIf { it.isNotBlank() },
                            documentId = item.optString("document_id", "").takeIf { it.isNotBlank() && it != "null" },
                            blockId = item.optString("block_id", "").takeIf { it.isNotBlank() && it != "null" },
                            createdAt = item.optString("created_at", "").takeIf { it.isNotBlank() && it != "null" },
                            forceShow = false,
                            occurrenceKey = item.optString("occurrence_key", "").takeIf { it.isNotBlank() && it != "null" }
                        )
                    }

                    val tasksArr = json.optJSONArray("tasks") ?: JSONArray()
                    val updatedItems = mutableListOf<RecurringScheduleItem>()
                    for (i in 0 until tasksArr.length()) {
                        val entry = tasksArr.optJSONObject(i) ?: continue
                        val docId = entry.optString("document_id", "").trim()
                        val taskId = entry.optString("task_id", "").trim()
                        if (docId.isEmpty() || taskId.isEmpty()) continue
                        val title = entry.optString("title", "Due task").trim().ifEmpty { "Due task" }
                        val docTitle = entry.optString("document_title", "").trim()
                        val status = entry.optString("status", "").trim()
                        val due = entry.optBoolean("due", false)
                        val dueAtMs = entry.optLong("due_at_ms", 0L)
                        val occurrenceKey = entry.optString("occurrence_key", "")
                        val dedupKey = entry.optString("dedup_key", "")
                        val completedCount = entry.optLong("completed_count", 0L)
                        val lastCompletionId = entry.optString("last_completion_id", "")
                            .takeIf { it.isNotBlank() && it != "null" }
                            .orEmpty()
                        val scheduleSummary = entry.optString("schedule_summary", "")
                            .takeIf { it.isNotBlank() && it != "null" }
                            .orEmpty()
                        val scheduleMode = entry.optString("schedule_mode", "")
                            .takeIf { it.isNotBlank() && it != "null" }
                            .orEmpty()
                        val rotationMode = entry.optString("rotation_mode", "")
                            .takeIf { it.isNotBlank() && it != "null" }
                            .orEmpty()
                        val assigneeName = entry.optString("assignee_name", "")
                            .takeIf { it.isNotBlank() && it != "null" }
                            .orEmpty()
                        val nextAssigneeName = entry.optString("next_assignee_name", "")
                            .takeIf { it.isNotBlank() && it != "null" }
                            .orEmpty()
                        val rotatesToOther = entry.optBoolean("rotates_to_other", false)
                        val poolArr = entry.optJSONArray("assignee_pool")
                        val assigneePool = buildList<String> {
                            if (poolArr != null) {
                                for (p in 0 until minOf(poolArr.length(), 8)) {
                                    val name = poolArr.optString(p, "").trim()
                                    if (name.isNotEmpty() && name != "null") add(name)
                                }
                            }
                        }
                        val assigneePoolCount = entry.optInt("assignee_pool_count", assigneePool.size).coerceAtLeast(0)
                        val notifTitle = entry.optString("notification_title", "")
                            .takeIf { it.isNotBlank() && it != "null" }
                        val notifBody = entry.optString("notification_body", "")
                            .takeIf { it.isNotBlank() && it != "null" }
                        val url = entry.optString("url", "/#/p/$docId/b/$taskId")

                        if (due && dedupKey.isNotBlank() && !unreadTags.contains(dedupKey)) {
                            NotificationHelper.showNotification(
                                context = context,
                                title = notifTitle ?: RECURRING_REMINDER_TITLE,
                                body = notifBody ?: formatRecurringDueBody(title),
                                tag = dedupKey,
                                url = url,
                                id = null,
                                kind = "recurring_task_due",
                                documentId = docId,
                                blockId = taskId,
                                createdAt = null,
                                forceShow = false,
                                occurrenceKey = occurrenceKey.ifBlank { null }
                            )
                        }

                        updatedItems.add(
                            RecurringScheduleItem(
                                docId = docId,
                                taskId = taskId,
                                title = title,
                                dueAtMs = dueAtMs,
                                occurrenceKey = occurrenceKey,
                                dedupKey = dedupKey,
                                url = url,
                                documentTitle = docTitle,
                                status = status,
                                completedCount = completedCount,
                                lastCompletionId = lastCompletionId,
                                scheduleSummary = scheduleSummary,
                                scheduleMode = scheduleMode,
                                rotationMode = rotationMode,
                                assigneeName = assigneeName,
                                nextAssigneeName = nextAssigneeName,
                                rotatesToOther = rotatesToOther,
                                assigneePool = assigneePool,
                                assigneePoolCount = assigneePoolCount
                            )
                        )
                    }

                    val nextSchedule = StoredRecurringSchedule(
                        userId = schedule?.userId.orEmpty(),
                        updatedAt = checkedAtMs,
                        items = updatedItems
                    )
                    PlanrsPushStore.saveRecurringSchedule(
                        context,
                        PlanrsPushStore.serializeSchedule(nextSchedule)
                    )

                    val syncBanner = when {
                        flushedCount == 1 && lastRotatedNextName.isNotEmpty() -> {
                            if (lastRotatedTitle.isNotEmpty()) {
                                "Synced · $lastRotatedTitle · Next: $lastRotatedNextName"
                            } else {
                                "Synced · Next: $lastRotatedNextName"
                            }
                        }
                        flushedCount > 0 -> {
                            "Synced $flushedCount offline ${if (flushedCount == 1) "change" else "changes"}"
                        }
                        else -> ""
                    }
                    val finishedMs = System.currentTimeMillis()
                    WidgetSnapshotStore.mergeBackgroundCheck(
                        context = context,
                        origin = origin,
                        updatedTasks = updatedItems,
                        unreadArray = unread,
                        nowMs = finishedMs,
                        fetchStartedAtMs = fetchStartedAtMs,
                        statusMessage = syncBanner
                    )
                    WidgetSnapshotStore.refreshAllWidgets(context)
                    scheduleNextDueOneShot(context, updatedItems, checkedAtMs)
                    return Result.success()
                }
            } catch (_: Exception) {
                notifyOfflineFallback(context, dueCandidates)
                WidgetSnapshotStore.setSyncing(context, false)
                WidgetSnapshotStore.refreshAllWidgets(context)
                scheduleNextDueOneShot(context, items, nowMs)
                return Result.success()
            }
        }

        private fun flushPendingOp(
            origin: String,
            cookie: String,
            op: PendingTaskOp
        ): FlushOutcome {
            val (endpoint, payload) = when (op.kind) {
                PendingTaskOpKind.COMPLETE -> {
                    val body = JSONObject().apply {
                        put("document_id", op.docId)
                        put("task_id", op.taskId)
                        if (op.occurrenceKey.isNotEmpty()) {
                            put("occurrence_key", op.occurrenceKey)
                        }
                        if (op.createdAtMs > 0L) {
                            put("completed_at_ms", op.createdAtMs)
                        }
                    }
                    Pair("$origin/api/push/complete-recurring", body)
                }
                PendingTaskOpKind.UNDO -> {
                    val body = JSONObject().apply {
                        put("document_id", op.docId)
                        put("task_id", op.taskId)
                        if (op.completionId.isNotEmpty()) {
                            put("completion_id", op.completionId)
                        }
                        if (op.completedCount > 0L) {
                            put("completed_count", op.completedCount)
                        }
                    }
                    Pair("$origin/api/push/undo-recurring", body)
                }
            }
            val request = Request.Builder()
                .url(endpoint)
                .header("Cookie", cookie)
                .post(payload.toString().toRequestBody("application/json".toMediaType()))
                .build()
            return try {
                httpClient.newCall(request).execute().use { response ->
                    val raw = response.body.string()
                    when {
                        response.code in 200..299 -> {
                            val parsed = try {
                                if (raw.isNotBlank()) JSONObject(raw) else null
                            } catch (_: Exception) {
                                null
                            }
                            if (raw.isNotBlank() && parsed == null) {
                                FlushOutcome.Retry
                            } else {
                                FlushOutcome.Synced(
                                    assignedToUser = parsed?.optBoolean("assigned_to_user", true) ?: true,
                                    nextAssigneeName = parsed?.optString("assignee_name", "")
                                        ?.takeIf { it.isNotBlank() && it != "null" }
                                        .orEmpty(),
                                    title = parsed?.optString("title", "")
                                        ?.takeIf { it.isNotBlank() && it != "null" }
                                        .orEmpty()
                                )
                            }
                        }
                        PlanrsApiError.isAcknowledgedUnauthenticated(response.code, raw) -> FlushOutcome.Unauthorized
                        PlanrsApiError.isAcknowledgedClientRejection(response.code, raw) -> FlushOutcome.Drop
                        else -> FlushOutcome.Retry
                    }
                }
            } catch (_: Exception) {
                FlushOutcome.Retry
            }
        }

        private suspend fun handleSignedOut(context: Context) {
            PlanrsPushStore.saveRecurringSchedule(context, null)
            PlanrsPushStore.clearPendingReads(context)
            WidgetSnapshotStore.clear(context)
            WidgetSnapshotStore.refreshAllWidgets(context)
            cancelAll(context)
        }

        private fun mergeKnownTasks(
            scheduleItems: List<RecurringScheduleItem>,
            snapshot: WidgetSnapshot?
        ): List<RecurringScheduleItem> {
            if (snapshot == null || snapshot.dueTasks.isEmpty()) return scheduleItems
            val merged = scheduleItems.toMutableList()
            val seen = scheduleItems.map { it.docId to it.taskId }.toHashSet()
            for (task in snapshot.dueTasks) {
                if (task.docId.isBlank() || task.taskId.isBlank()) continue
                if (seen.add(task.docId to task.taskId)) {
                    merged.add(
                        RecurringScheduleItem(
                            docId = task.docId,
                            taskId = task.taskId,
                            title = task.title,
                            dueAtMs = task.dueAtMs,
                            occurrenceKey = task.occurrenceKey,
                            dedupKey = task.dedupKey,
                            url = task.url,
                            documentTitle = task.documentTitle,
                            status = task.status,
                            completedCount = task.completedCount,
                            lastCompletionId = task.lastCompletionId,
                            scheduleSummary = task.scheduleSummary,
                            scheduleMode = task.scheduleMode,
                            rotationMode = task.rotationMode,
                            assigneeName = task.assigneeName,
                            nextAssigneeName = task.nextAssigneeName,
                            rotatesToOther = task.rotatesToOther,
                            assigneePool = task.assigneePool,
                            assigneePoolCount = task.assigneePoolCount
                        )
                    )
                }
            }
            return merged
        }

        private fun notifyOfflineFallback(context: Context, dueCandidates: List<RecurringScheduleItem>) {
            for (item in dueCandidates) {
                if (item.dedupKey.isBlank()) continue
                NotificationHelper.showNotification(
                    context = context,
                    title = RECURRING_REMINDER_TITLE,
                    body = formatRecurringDueBody(item.title),
                    tag = item.dedupKey,
                    url = item.url,
                    id = null,
                    kind = "recurring_task_due",
                    documentId = item.docId,
                    blockId = item.taskId,
                    createdAt = null,
                    forceShow = false,
                    occurrenceKey = item.occurrenceKey.ifBlank { null }
                )
            }
        }

        fun formatRecurringDueBody(taskTitle: String): String {
            val trimmed = taskTitle.trim()
            if (trimmed.isEmpty()) return "Recurring task is due"
            val lower = trimmed.lowercase()
            return if (
                lower == "task" ||
                lower.endsWith(" task") ||
                lower.endsWith("-task") ||
                lower.endsWith("_task")
            ) {
                "$trimmed is due"
            } else {
                "$trimmed task is due"
            }
        }
        private const val NEXT_DUE_WORK_NAME = "planrs_recurring_next_due"
        private const val IMMEDIATE_WORK_NAME = "planrs_recurring_immediate"
        private const val PENDING_SYNC_WORK_NAME = "planrs_recurring_pending_sync"
        private const val MAX_FETCH_TASKS = 32
        const val MAX_REFRESH_INTERVAL_MINUTES = 30L
        const val MAX_REFRESH_INTERVAL_MS = MAX_REFRESH_INTERVAL_MINUTES * 60L * 1000L
        const val MIN_ONE_SHOT_DELAY_MS = 5_000L

        private val httpClient = OkHttpClient.Builder()
            .connectTimeout(8, TimeUnit.SECONDS)
            .readTimeout(8, TimeUnit.SECONDS)
            .build()

        fun sessionCookieFor(origin: String): String? {
            val raw = try {
                CookieManager.getInstance().getCookie(origin)
            } catch (_: Exception) {
                null
            } ?: return null
            val hasSession = raw.split(';').any { part ->
                val trimmed = part.trim()
                trimmed.startsWith("session=") && trimmed.length > "session=".length
            }
            return if (hasSession) raw else null
        }

        fun hasSessionCookie(context: Context): Boolean {
            val origin = ServerOriginStore.getOrigin(context) ?: return false
            return !sessionCookieFor(origin).isNullOrBlank()
        }

        fun computeNextRefreshDelayMs(
            dueTimestampsMs: Collection<Long>,
            nowMs: Long,
            lastRefreshedAtMs: Long
        ): Long? {
            val valid = dueTimestampsMs.filter { it > 0L }
            if (valid.isEmpty()) return null
            if (valid.any { it > lastRefreshedAtMs && it <= nowMs }) {
                return MIN_ONE_SHOT_DELAY_MS
            }
            val nextUpcoming = valid.filter { it > nowMs }.minOrNull() ?: return null
            return (nextUpcoming - nowMs).coerceIn(MIN_ONE_SHOT_DELAY_MS, MAX_REFRESH_INTERVAL_MS)
        }

        fun shouldRefreshOnWidgetUpdate(
            snapshot: WidgetSnapshot?,
            nowMs: Long,
            hasSessionCookie: Boolean = false,
            hasPendingOps: Boolean = false
        ): Boolean {
            if (hasPendingOps) return true
            if (snapshot == null) return hasSessionCookie
            if (nowMs - snapshot.updatedAtMs >= MAX_REFRESH_INTERVAL_MS) return true
            return snapshot.dueTasks.any { it.dueAtMs > snapshot.updatedAtMs && it.dueAtMs <= nowMs }
        }

        fun scheduleFromStored(context: Context) {
            val schedule = PlanrsPushStore.readRecurringSchedule(context)
            val snapshot = WidgetSnapshotStore.read(context)
            val wm = WorkManager.getInstance(context)
            val constraints = Constraints.Builder()
                .setRequiredNetworkType(NetworkType.CONNECTED)
                .build()
            val periodic = PeriodicWorkRequestBuilder<RecurringCheckWorker>(
                MAX_REFRESH_INTERVAL_MINUTES,
                TimeUnit.MINUTES
            )
                .setConstraints(constraints)
                .build()
            wm.enqueueUniquePeriodicWork(
                PERIODIC_WORK_NAME,
                ExistingPeriodicWorkPolicy.UPDATE,
                periodic
            )
            val lastRefreshedAtMs = maxOf(
                PlanrsPushStore.getLastVerifySyncAt(context),
                snapshot?.updatedAtMs ?: 0L
            )
            val dueTimestamps = buildList {
                schedule?.items?.forEach { add(it.dueAtMs) }
                snapshot?.dueTasks?.forEach { add(it.dueAtMs) }
            }
            scheduleOneShotForTimestamps(wm, dueTimestamps, System.currentTimeMillis(), lastRefreshedAtMs)
        }

        fun enqueueImmediateRefresh(context: Context) {
            val request = OneTimeWorkRequestBuilder<RecurringCheckWorker>()
                .setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
                .build()
            WorkManager.getInstance(context).enqueueUniqueWork(
                IMMEDIATE_WORK_NAME,
                ExistingWorkPolicy.REPLACE,
                request
            )
        }

        fun enqueuePendingSync(context: Context) {
            val constraints = Constraints.Builder()
                .setRequiredNetworkType(NetworkType.CONNECTED)
                .build()
            val request = OneTimeWorkRequestBuilder<RecurringCheckWorker>()
                .setConstraints(constraints)
                .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS)
                .build()
            WorkManager.getInstance(context).enqueueUniqueWork(
                PENDING_SYNC_WORK_NAME,
                ExistingWorkPolicy.REPLACE,
                request
            )
        }

        fun cancelAll(context: Context) {
            val wm = WorkManager.getInstance(context)
            wm.cancelUniqueWork(PERIODIC_WORK_NAME)
            wm.cancelUniqueWork(NEXT_DUE_WORK_NAME)
            wm.cancelUniqueWork(IMMEDIATE_WORK_NAME)
            wm.cancelUniqueWork(PENDING_SYNC_WORK_NAME)
        }

        private fun scheduleNextDueOneShot(
            context: Context,
            items: List<RecurringScheduleItem>,
            lastRefreshedAtMs: Long
        ) {
            val wm = WorkManager.getInstance(context)
            val nowMs = System.currentTimeMillis()
            scheduleOneShotForTimestamps(
                wm = wm,
                dueTimestamps = items.map { it.dueAtMs },
                nowMs = nowMs,
                lastRefreshedAtMs = lastRefreshedAtMs
            )
        }

        private fun scheduleOneShotForTimestamps(
            wm: WorkManager,
            dueTimestamps: List<Long>,
            nowMs: Long,
            lastRefreshedAtMs: Long
        ) {
            val delayMs = computeNextRefreshDelayMs(dueTimestamps, nowMs, lastRefreshedAtMs)
            if (delayMs == null) {
                wm.cancelUniqueWork(NEXT_DUE_WORK_NAME)
                return
            }
            val oneShot = OneTimeWorkRequestBuilder<RecurringCheckWorker>()
                .setInitialDelay(delayMs, TimeUnit.MILLISECONDS)
                .build()
            wm.enqueueUniqueWork(
                NEXT_DUE_WORK_NAME,
                ExistingWorkPolicy.REPLACE,
                oneShot
            )
        }
    }
}
