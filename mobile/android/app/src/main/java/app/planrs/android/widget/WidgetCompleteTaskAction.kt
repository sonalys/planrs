package app.planrs.android.widget

import android.content.Context
import androidx.glance.GlanceId
import androidx.glance.action.ActionParameters
import androidx.glance.appwidget.action.ActionCallback
import app.planrs.android.ServerOriginStore
import app.planrs.android.push.NotificationHelper
import app.planrs.android.push.PlanrsApiError
import app.planrs.android.push.PlanrsPushStore
import app.planrs.android.push.RecurringCheckWorker
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.util.concurrent.TimeUnit

class WidgetCompleteTaskAction : ActionCallback {
    override suspend fun onAction(
        context: Context,
        glanceId: GlanceId,
        parameters: ActionParameters
    ) {
        executeTaskAction(
            context = context,
            docId = parameters[KEY_DOC_ID]?.trim().orEmpty(),
            taskId = parameters[KEY_TASK_ID]?.trim().orEmpty(),
            occurrenceKey = parameters[KEY_OCCURRENCE_KEY]?.trim().orEmpty(),
            dedupKey = parameters[KEY_DEDUP_KEY]?.trim().orEmpty(),
            completionId = parameters[KEY_COMPLETION_ID]?.trim().orEmpty(),
            completedCount = parameters[KEY_COMPLETED_COUNT] ?: 0L,
            actionMode = parameters[KEY_ACTION]?.trim().orEmpty(),
            useShortCallTimeout = false
        )
    }

    enum class TaskActionResult {
        INVALID,
        CANCELLED_LOCAL,
        SYNCED,
        QUEUED_OFFLINE,
        REJECTED,
        UNAUTHORIZED
    }

    companion object {
        const val ACTION_COMPLETE = "complete"
        const val ACTION_UNDO = "undo"

        val KEY_DOC_ID = ActionParameters.Key<String>("doc_id")
        val KEY_TASK_ID = ActionParameters.Key<String>("task_id")
        val KEY_OCCURRENCE_KEY = ActionParameters.Key<String>("occurrence_key")
        val KEY_DEDUP_KEY = ActionParameters.Key<String>("dedup_key")
        val KEY_COMPLETION_ID = ActionParameters.Key<String>("completion_id")
        val KEY_COMPLETED_COUNT = ActionParameters.Key<Long>("completed_count")
        val KEY_ACTION = ActionParameters.Key<String>("action")

        private val httpClient = OkHttpClient.Builder()
            .connectTimeout(8, TimeUnit.SECONDS)
            .readTimeout(8, TimeUnit.SECONDS)
            .build()

        private val shortHttpClient = OkHttpClient.Builder()
            .connectTimeout(4, TimeUnit.SECONDS)
            .readTimeout(5, TimeUnit.SECONDS)
            .callTimeout(6, TimeUnit.SECONDS)
            .build()

        suspend fun executeTaskAction(
            context: Context,
            docId: String,
            taskId: String,
            occurrenceKey: String,
            dedupKey: String,
            completionId: String = "",
            completedCount: Long = 0L,
            actionMode: String = ACTION_COMPLETE,
            useShortCallTimeout: Boolean = false
        ): TaskActionResult {
            val cleanDocId = docId.trim()
            val cleanTaskId = taskId.trim()
            val cleanOcc = occurrenceKey.trim()
            val cleanDedup = dedupKey.trim()
            val cleanCompletionId = completionId.trim()
            val cleanMode = actionMode.trim()
            if (cleanDocId.isEmpty() || cleanTaskId.isEmpty()) return TaskActionResult.INVALID

            val isUndo = cleanMode == ACTION_UNDO
            val nowMs = System.currentTimeMillis()

            val cancelledOpKind = if (isUndo) PendingTaskOpKind.COMPLETE else PendingTaskOpKind.UNDO
            val cancelledLocally = WidgetSnapshotStore.cancelLocalPendingOp(
                context = context,
                docId = cleanDocId,
                taskId = cleanTaskId,
                expectedKind = cancelledOpKind,
                statusMessage = if (isUndo) "Undid offline completion" else "Restored completion",
                nowMs = nowMs
            )
            if (cancelledLocally) {
                WidgetSnapshotStore.refreshDueTasksWidgets(context)
                return TaskActionResult.CANCELLED_LOCAL
            }

            val opKind = if (isUndo) PendingTaskOpKind.UNDO else PendingTaskOpKind.COMPLETE
            val existingTask = WidgetSnapshotStore.beginTaskOpOnDisk(
                context = context,
                kind = opKind,
                docId = cleanDocId,
                taskId = cleanTaskId,
                title = "",
                occurrenceKey = cleanOcc,
                dedupKey = cleanDedup,
                completionId = cleanCompletionId,
                completedCount = completedCount,
                nowMs = nowMs
            )
            val taskTitle = existingTask?.title.orEmpty()
            val effectiveOcc = existingTask?.occurrenceKey?.takeIf { it.isNotBlank() } ?: cleanOcc
            val effectiveDedup = existingTask?.dedupKey?.takeIf { it.isNotBlank() } ?: cleanDedup
            val effectiveCompletionId = existingTask?.lastCompletionId?.takeIf { it.isNotBlank() } ?: cleanCompletionId
            val effectiveCount = existingTask?.completedCount?.takeIf { it > 0L } ?: completedCount

            if (!isUndo && effectiveDedup.isNotEmpty()) {
                NotificationHelper.dismissByTag(context, effectiveDedup)
            }
            WidgetSnapshotStore.refreshDueTasksWidgets(context)

            val offlineCompleteBanner = if (!isUndo && existingTask?.rotatesToOther == true) {
                val nextWho = formatNextAssigneeForWidget(existingTask).ifBlank { "other" }
                "Offline · Next: $nextWho · Tap to undo"
            } else if (isUndo) {
                "Undo saved offline · Will sync when online"
            } else {
                "Saved offline · Will sync when online"
            }

            val origin = ServerOriginStore.getOrigin(context)
            val cookie = origin?.let { RecurringCheckWorker.sessionCookieFor(it) }
            if (origin == null || cookie.isNullOrBlank()) {
                WidgetSnapshotStore.markTaskPendingOfflineToDisk(
                    context = context,
                    docId = cleanDocId,
                    taskId = cleanTaskId,
                    kind = opKind,
                    statusMessage = if (!isUndo && existingTask?.rotatesToOther == true) {
                        offlineCompleteBanner
                    } else {
                        "Saved offline · Open planrs to sync"
                    },
                    nowMs = System.currentTimeMillis()
                )
                WidgetSnapshotStore.refreshDueTasksWidgets(context)
                return TaskActionResult.QUEUED_OFFLINE
            }

            val (endpoint, payload) = if (isUndo) {
                val body = JSONObject().apply {
                    put("document_id", cleanDocId)
                    put("task_id", cleanTaskId)
                    if (effectiveCompletionId.isNotEmpty()) {
                        put("completion_id", effectiveCompletionId)
                    }
                    if (effectiveCount > 0L) {
                        put("completed_count", effectiveCount)
                    }
                }
                Pair("$origin/api/push/undo-recurring", body)
            } else {
                val body = JSONObject().apply {
                    put("document_id", cleanDocId)
                    put("task_id", cleanTaskId)
                    if (effectiveOcc.isNotEmpty()) {
                        put("occurrence_key", effectiveOcc)
                    }
                    put("completed_at_ms", nowMs)
                }
                Pair("$origin/api/push/complete-recurring", body)
            }

            val request = Request.Builder()
                .url(endpoint)
                .header("Cookie", cookie)
                .post(payload.toString().toRequestBody("application/json".toMediaType()))
                .build()

            val client = if (useShortCallTimeout) shortHttpClient else httpClient
            val outcome = withContext(Dispatchers.IO) {
                try {
                    client.newCall(request).execute().use { response ->
                        Pair(response.code, response.body.string())
                    }
                } catch (_: Exception) {
                    Pair(-1, "")
                }
            }

            val (statusCode, rawBody) = outcome
            if (PlanrsApiError.isAcknowledgedUnauthenticated(statusCode, rawBody)) {
                PlanrsPushStore.saveRecurringSchedule(context, null)
                PlanrsPushStore.clearPendingReads(context)
                WidgetSnapshotStore.clear(context)
                RecurringCheckWorker.cancelAll(context)
                WidgetSnapshotStore.refreshAllWidgets(context)
                return TaskActionResult.UNAUTHORIZED
            }
            if (PlanrsApiError.isAcknowledgedClientRejection(statusCode, rawBody)) {
                val msg = when (statusCode) {
                    403 -> "Read-only task"
                    404 -> "Task no longer exists"
                    else -> "Couldn't update task"
                }
                WidgetSnapshotStore.revertTaskOpToDisk(
                    context = context,
                    docId = cleanDocId,
                    taskId = cleanTaskId,
                    statusMessage = msg,
                    nowMs = System.currentTimeMillis()
                )
                WidgetSnapshotStore.refreshDueTasksWidgets(context)
                return TaskActionResult.REJECTED
            }
            if (statusCode !in 200..299) {
                WidgetSnapshotStore.markTaskPendingOfflineToDisk(
                    context = context,
                    docId = cleanDocId,
                    taskId = cleanTaskId,
                    kind = opKind,
                    statusMessage = offlineCompleteBanner,
                    nowMs = System.currentTimeMillis()
                )
                RecurringCheckWorker.enqueuePendingSync(context)
                WidgetSnapshotStore.refreshDueTasksWidgets(context)
                return TaskActionResult.QUEUED_OFFLINE
            }

            val json = try {
                JSONObject(rawBody)
            } catch (_: Exception) {
                WidgetSnapshotStore.markTaskPendingOfflineToDisk(
                    context = context,
                    docId = cleanDocId,
                    taskId = cleanTaskId,
                    kind = opKind,
                    statusMessage = offlineCompleteBanner,
                    nowMs = System.currentTimeMillis()
                )
                RecurringCheckWorker.enqueuePendingSync(context)
                WidgetSnapshotStore.refreshDueTasksWidgets(context)
                return TaskActionResult.QUEUED_OFFLINE
            }

            val finishedMs = System.currentTimeMillis()
            val nextDueAtMs = json.optLong("next_due_at_ms", -1L).takeIf { it > 0L }
            val nextOccurrenceKey = json.optString("occurrence_key", "").takeIf { it.isNotBlank() && it != "null" }
            val nextDedupKey = json.optString("dedup_key", "").takeIf { it.isNotBlank() && it != "null" }
            val nextTitle = json.optString("title", "").takeIf { it.isNotBlank() && it != "null" }
            val nextStatus = json.optString("status", "").takeIf { it.isNotBlank() && it != "null" }.orEmpty()
            val assignedToUser = json.optBoolean("assigned_to_user", true)
            val nextCompletedCount = json.optLong("completed_count", 0L)
            val nextCompletionId = if (isUndo) {
                json.optString("last_completion_id", "").takeIf { it.isNotBlank() && it != "null" }.orEmpty()
            } else {
                json.optString("completion_id", "").takeIf { it.isNotBlank() && it != "null" }.orEmpty()
            }
            val scheduleSummary = json.optString("schedule_summary", "").takeIf { it.isNotBlank() && it != "null" }
            val scheduleMode = json.optString("schedule_mode", "").takeIf { it.isNotBlank() && it != "null" }
            val rotationMode = json.optString("rotation_mode", "").takeIf { it.isNotBlank() && it != "null" }
            val hasDisplayMeta = json.has("rotates_to_other") ||
                json.has("rotation_mode") ||
                json.has("assignee_pool_count")
            val responseAssigneeName = json.optString("assignee_name", "").takeIf { it.isNotBlank() && it != "null" }.orEmpty()
            val responseNextAssigneeName = json.optString("next_assignee_name", "").takeIf { it.isNotBlank() && it != "null" }.orEmpty()
            val responseRotatesToOther = if (json.has("rotates_to_other")) json.optBoolean("rotates_to_other", false) else null
            val updatedAssigneeName = if (json.has("assignee_name") || hasDisplayMeta) responseAssigneeName else null
            val updatedNextAssigneeName = if (json.has("next_assignee_name") || hasDisplayMeta) responseNextAssigneeName else null
            val poolArr = json.optJSONArray("assignee_pool")
            val responsePool: List<String>? = if (json.has("assignee_pool") || hasDisplayMeta) {
                buildList<String> {
                    if (poolArr != null) {
                        for (i in 0 until minOf(poolArr.length(), 8)) {
                            val name = poolArr.optString(i, "").trim()
                            if (name.isNotEmpty() && name != "null") add(name)
                        }
                    }
                }
            } else {
                null
            }
            val responsePoolCount = if (json.has("assignee_pool_count")) {
                json.optInt("assignee_pool_count", responsePool?.size ?: 0).coerceAtLeast(0)
            } else {
                null
            }
            val displayTitle = nextTitle ?: taskTitle.ifBlank { "Task" }

            val schedule = PlanrsPushStore.readRecurringSchedule(context)
            if (schedule != null) {
                val updatedItems = schedule.items.mapNotNull { item ->
                    if (item.docId == cleanDocId && item.taskId == cleanTaskId) {
                        if (assignedToUser && nextDueAtMs != null) {
                            item.copy(
                                title = displayTitle,
                                dueAtMs = nextDueAtMs,
                                occurrenceKey = nextOccurrenceKey ?: "",
                                dedupKey = nextDedupKey ?: item.dedupKey,
                                status = nextStatus,
                                completedCount = nextCompletedCount,
                                lastCompletionId = nextCompletionId,
                                scheduleSummary = scheduleSummary ?: item.scheduleSummary,
                                scheduleMode = scheduleMode ?: item.scheduleMode,
                                rotationMode = rotationMode ?: item.rotationMode,
                                assigneeName = updatedAssigneeName ?: item.assigneeName,
                                nextAssigneeName = updatedNextAssigneeName ?: item.nextAssigneeName,
                                rotatesToOther = responseRotatesToOther ?: item.rotatesToOther,
                                assigneePool = responsePool ?: item.assigneePool,
                                assigneePoolCount = responsePoolCount ?: item.assigneePoolCount
                            )
                        } else {
                            null
                        }
                    } else {
                        item
                    }
                }
                PlanrsPushStore.saveRecurringSchedule(
                    context,
                    PlanrsPushStore.serializeSchedule(schedule.copy(updatedAt = finishedMs, items = updatedItems))
                )
            }

            if (isUndo) {
                WidgetSnapshotStore.applyTaskUndoToDisk(
                    context = context,
                    docId = cleanDocId,
                    taskId = cleanTaskId,
                    nextDueAtMs = nextDueAtMs,
                    nextOccurrenceKey = nextOccurrenceKey,
                    nextDedupKey = nextDedupKey,
                    title = nextTitle,
                    assignedToUser = assignedToUser,
                    nextStatus = nextStatus,
                    completedCount = nextCompletedCount,
                    lastCompletionId = nextCompletionId,
                    statusMessage = "Undone · $displayTitle",
                    scheduleSummary = scheduleSummary,
                    scheduleMode = scheduleMode,
                    rotationMode = rotationMode,
                    assigneeName = updatedAssigneeName,
                    nextAssigneeName = updatedNextAssigneeName,
                    rotatesToOther = responseRotatesToOther,
                    assigneePool = responsePool,
                    assigneePoolCount = responsePoolCount,
                    nowMs = finishedMs
                )
            } else {
                val doneMsg = when {
                    !assignedToUser && responseAssigneeName.isNotEmpty() ->
                        "Done · $displayTitle · Next: $responseAssigneeName"
                    !assignedToUser ->
                        "Done · $displayTitle · Rotated"
                    nextDueAtMs != null && nextDueAtMs > finishedMs ->
                        "Done · $displayTitle · Next ${formatReminderDueLabel(nextDueAtMs, finishedMs)}"
                    else ->
                        "Done · $displayTitle"
                }
                WidgetSnapshotStore.applyTaskCompletionToDisk(
                    context = context,
                    docId = cleanDocId,
                    taskId = cleanTaskId,
                    nextDueAtMs = nextDueAtMs,
                    nextOccurrenceKey = nextOccurrenceKey,
                    nextDedupKey = nextDedupKey,
                    title = nextTitle,
                    assignedToUser = assignedToUser,
                    nextStatus = nextStatus,
                    completedCount = nextCompletedCount,
                    completionId = nextCompletionId,
                    statusMessage = doneMsg,
                    scheduleSummary = scheduleSummary,
                    scheduleMode = scheduleMode,
                    rotationMode = rotationMode,
                    assigneeName = updatedAssigneeName,
                    nextAssigneeName = updatedNextAssigneeName,
                    rotatesToOther = responseRotatesToOther,
                    assigneePool = responsePool,
                    assigneePoolCount = responsePoolCount,
                    nowMs = finishedMs
                )
            }
            RecurringCheckWorker.scheduleFromStored(context)
            WidgetSnapshotStore.refreshAllWidgets(context)
            return TaskActionResult.SYNCED
        }
    }
}
