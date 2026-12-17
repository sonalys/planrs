package app.planrs.android.push

import android.content.Context
import android.webkit.CookieManager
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
        val context = applicationContext
        val origin = ServerOriginStore.getOrigin(context) ?: return Result.success()
        val nowMs = System.currentTimeMillis()
        val schedule = PlanrsPushStore.readRecurringSchedule(context)
        val items = schedule?.items.orEmpty()
        val notified = PlanrsPushStore.readNotifiedTags(context, nowMs)
        val dueCandidates = items.filter { it.dueAtMs <= nowMs && !notified.containsKey(it.dedupKey) }

        val cookie = try {
            CookieManager.getInstance().getCookie(origin)
        } catch (_: Exception) {
            null
        }
        if (cookie.isNullOrBlank()) {
            return Result.success()
        }

        val ordered = items.sortedBy { it.dueAtMs }.take(MAX_VERIFY_CANDIDATES)
        val candidatesArray = JSONArray()
        for (item in ordered) {
            candidatesArray.put(
                JSONObject().apply {
                    put("document_id", item.docId)
                    put("task_id", item.taskId)
                    if (item.occurrenceKey.isNotBlank()) {
                        put("occurrence_key", item.occurrenceKey)
                    } else {
                        put("occurrence_key", JSONObject.NULL)
                    }
                }
            )
        }
        val reqBody = JSONObject().apply { put("candidates", candidatesArray) }.toString()
        val request = Request.Builder()
            .url("$origin/api/push/verify-due")
            .header("Cookie", cookie)
            .post(reqBody.toRequestBody("application/json".toMediaType()))
            .build()

        try {
            httpClient.newCall(request).execute().use { response ->
                if (response.code == 401 || response.code == 403) {
                    PlanrsPushStore.saveRecurringSchedule(context, null)
                    WidgetSnapshotStore.clear(context)
                    WidgetSnapshotStore.refreshAllWidgets(context)
                    cancelAll(context)
                    return Result.success()
                }
                if (!response.isSuccessful) {
                    notifyOfflineFallback(context, dueCandidates)
                    return Result.retry()
                }
                val json = JSONObject(response.body?.string().orEmpty())
                PlanrsPushStore.setLastVerifySyncAt(context, json.optLong("checked_at_ms", nowMs))

                val results = json.optJSONArray("results") ?: JSONArray()
                val updatedItems = items.toMutableList()
                for (i in 0 until results.length()) {
                    val res = results.optJSONObject(i) ?: continue
                    val docId = res.optString("document_id", "")
                    val taskId = res.optString("task_id", "")
                    val due = res.optBoolean("due", false)
                    val dedupKey = res.optString("dedup_key", "").takeIf { it.isNotBlank() && it != "null" }
                    val nextDueAtMs = res.optLong("next_due_at_ms", -1L).takeIf { it > 0L }
                    val title = res.optString("title", "").takeIf { it.isNotBlank() && it != "null" }
                    val body = res.optString("body", "").takeIf { it.isNotBlank() && it != "null" }
                    val url = res.optString("url", "/#/notifications")

                    if (due && dedupKey != null) {
                        NotificationHelper.showNotification(
                            context = context,
                            title = title ?: "Task due",
                            body = body ?: "A recurring task is due.",
                            tag = dedupKey,
                            url = url,
                            id = null,
                            kind = "recurring_task_due",
                            documentId = docId.ifBlank { null },
                            blockId = taskId.ifBlank { null },
                            createdAt = null,
                            forceShow = false
                        )
                    }

                    val existingIndex = updatedItems.indexOfFirst { it.docId == docId && it.taskId == taskId }
                    if (existingIndex >= 0) {
                        if (nextDueAtMs != null) {
                            val current = updatedItems[existingIndex]
                            updatedItems[existingIndex] = current.copy(
                                dueAtMs = nextDueAtMs,
                                occurrenceKey = res.optString("occurrence_key", current.occurrenceKey),
                                dedupKey = dedupKey ?: current.dedupKey,
                                title = title ?: current.title,
                                url = url
                            )
                        } else if (!due) {
                            updatedItems.removeAt(existingIndex)
                        }
                    }
                }

                val unread = json.optJSONArray("unread_notifications") ?: JSONArray()
                for (i in 0 until unread.length()) {
                    val item = unread.optJSONObject(i) ?: continue
                    val tag = item.optString("tag", "")
                    if (tag.isBlank()) continue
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
                        forceShow = false
                    )
                }

                if (schedule != null) {
                    val nextSchedule = schedule.copy(updatedAt = nowMs, items = updatedItems)
                    PlanrsPushStore.saveRecurringSchedule(context, PlanrsPushStore.serializeSchedule(nextSchedule))
                }
                WidgetSnapshotStore.mergeBackgroundCheck(context, updatedItems, unread)
                WidgetSnapshotStore.refreshAllWidgets(context)
                scheduleNextDueOneShot(context, updatedItems)
                return Result.success()
            }
        } catch (_: Exception) {
            notifyOfflineFallback(context, dueCandidates)
            return Result.success()
        }
    }

    private fun notifyOfflineFallback(context: Context, dueCandidates: List<RecurringScheduleItem>) {
        for (item in dueCandidates) {
            NotificationHelper.showNotification(
                context = context,
                title = item.title,
                body = "Due now",
                tag = item.dedupKey,
                url = item.url,
                id = null,
                kind = "recurring_task_due",
                documentId = item.docId,
                blockId = item.taskId,
                createdAt = null,
                forceShow = false
            )
        }
    }

    companion object {
        private const val PERIODIC_WORK_NAME = "planrs_recurring_periodic"
        private const val NEXT_DUE_WORK_NAME = "planrs_recurring_next_due"
        private const val IMMEDIATE_WORK_NAME = "planrs_recurring_immediate"
        private const val MAX_VERIFY_CANDIDATES = 64

        private val httpClient = OkHttpClient.Builder()
            .connectTimeout(8, TimeUnit.SECONDS)
            .readTimeout(8, TimeUnit.SECONDS)
            .build()

        fun scheduleFromStored(context: Context) {
            val schedule = PlanrsPushStore.readRecurringSchedule(context)
            val wm = WorkManager.getInstance(context)
            val constraints = Constraints.Builder()
                .setRequiredNetworkType(NetworkType.CONNECTED)
                .build()
            val periodic = PeriodicWorkRequestBuilder<RecurringCheckWorker>(3, TimeUnit.HOURS)
                .setConstraints(constraints)
                .build()
            wm.enqueueUniquePeriodicWork(
                PERIODIC_WORK_NAME,
                ExistingPeriodicWorkPolicy.UPDATE,
                periodic
            )
            scheduleNextDueOneShot(context, schedule?.items.orEmpty())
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

        fun cancelAll(context: Context) {
            val wm = WorkManager.getInstance(context)
            wm.cancelUniqueWork(PERIODIC_WORK_NAME)
            wm.cancelUniqueWork(NEXT_DUE_WORK_NAME)
            wm.cancelUniqueWork(IMMEDIATE_WORK_NAME)
        }

        private fun scheduleNextDueOneShot(context: Context, items: List<RecurringScheduleItem>) {
            val wm = WorkManager.getInstance(context)
            val nowMs = System.currentTimeMillis()
            val notified = PlanrsPushStore.readNotifiedTags(context, nowMs)
            val next = items
                .filter { !notified.containsKey(it.dedupKey) }
                .minByOrNull { it.dueAtMs }
            if (next == null) {
                wm.cancelUniqueWork(NEXT_DUE_WORK_NAME)
                return
            }
            val delayMs = (next.dueAtMs - nowMs).coerceAtLeast(15_000L)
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
