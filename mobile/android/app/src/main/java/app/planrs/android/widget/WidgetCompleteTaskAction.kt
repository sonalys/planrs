package app.planrs.android.widget

import android.content.Context
import android.webkit.CookieManager
import androidx.glance.GlanceId
import androidx.glance.action.ActionParameters
import androidx.glance.appwidget.action.ActionCallback
import androidx.glance.appwidget.updateAll
import app.planrs.android.ServerOriginStore
import app.planrs.android.push.NotificationHelper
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
        val docId = parameters[KEY_DOC_ID]?.trim().orEmpty()
        val taskId = parameters[KEY_TASK_ID]?.trim().orEmpty()
        val occurrenceKey = parameters[KEY_OCCURRENCE_KEY]?.trim().orEmpty()
        val dedupKey = parameters[KEY_DEDUP_KEY]?.trim().orEmpty()
        if (docId.isEmpty() || taskId.isEmpty()) return

        val origin = ServerOriginStore.getOrigin(context) ?: return
        val cookie = try {
            CookieManager.getInstance().getCookie(origin)
        } catch (_: Exception) {
            null
        }
        if (cookie.isNullOrBlank()) {
            DueTasksWidget().updateAll(context)
            return
        }

        WidgetSnapshotStore.setTaskCompleting(context, docId, taskId, true)
        DueTasksWidget().updateAll(context)

        val body = JSONObject().apply {
            put("document_id", docId)
            put("task_id", taskId)
            if (occurrenceKey.isNotEmpty()) {
                put("occurrence_key", occurrenceKey)
            }
        }.toString()

        val request = Request.Builder()
            .url("$origin/api/push/complete-recurring")
            .header("Cookie", cookie)
            .post(body.toRequestBody("application/json".toMediaType()))
            .build()

        val outcome = withContext(Dispatchers.IO) {
            try {
                httpClient.newCall(request).execute().use { response ->
                    val code = response.code
                    val raw = response.body?.string().orEmpty()
                    Pair(code, raw)
                }
            } catch (_: Exception) {
                Pair(-1, "")
            }
        }

        val (statusCode, rawBody) = outcome
        if (statusCode == 401 || statusCode == 403) {
            PlanrsPushStore.saveRecurringSchedule(context, null)
            WidgetSnapshotStore.clear(context)
            RecurringCheckWorker.cancelAll(context)
            WidgetSnapshotStore.refreshAllWidgets(context)
            return
        }
        if (statusCode !in 200..299) {
            WidgetSnapshotStore.setTaskCompleting(context, docId, taskId, false)
            DueTasksWidget().updateAll(context)
            return
        }

        val json = try {
            JSONObject(rawBody)
        } catch (_: Exception) {
            WidgetSnapshotStore.setTaskCompleting(context, docId, taskId, false)
            DueTasksWidget().updateAll(context)
            return
        }

        val nowMs = System.currentTimeMillis()
        val nextDueAtMs = json.optLong("next_due_at_ms", -1L).takeIf { it > 0L }
        val nextOccurrenceKey = json.optString("occurrence_key", "").takeIf { it.isNotBlank() && it != "null" }
        val nextDedupKey = json.optString("dedup_key", "").takeIf { it.isNotBlank() && it != "null" }
        val nextTitle = json.optString("title", "").takeIf { it.isNotBlank() && it != "null" }

        if (dedupKey.isNotEmpty()) {
            NotificationHelper.dismissByTag(context, dedupKey)
        }

        val schedule = PlanrsPushStore.readRecurringSchedule(context)
        if (schedule != null) {
            val updatedItems = schedule.items.mapNotNull { item ->
                if (item.docId == docId && item.taskId == taskId) {
                    if (nextDueAtMs != null) {
                        item.copy(
                            title = nextTitle ?: item.title,
                            dueAtMs = nextDueAtMs,
                            occurrenceKey = nextOccurrenceKey ?: "",
                            dedupKey = nextDedupKey ?: item.dedupKey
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
                PlanrsPushStore.serializeSchedule(schedule.copy(updatedAt = nowMs, items = updatedItems))
            )
        }

        WidgetSnapshotStore.applyTaskCompletionToDisk(
            context = context,
            docId = docId,
            taskId = taskId,
            nextDueAtMs = nextDueAtMs,
            nextOccurrenceKey = nextOccurrenceKey,
            nextDedupKey = nextDedupKey,
            title = nextTitle,
            nowMs = nowMs
        )
        RecurringCheckWorker.scheduleFromStored(context)
        WidgetSnapshotStore.refreshAllWidgets(context)
    }

    companion object {
        val KEY_DOC_ID = ActionParameters.Key<String>("doc_id")
        val KEY_TASK_ID = ActionParameters.Key<String>("task_id")
        val KEY_OCCURRENCE_KEY = ActionParameters.Key<String>("occurrence_key")
        val KEY_DEDUP_KEY = ActionParameters.Key<String>("dedup_key")

        private val httpClient = OkHttpClient.Builder()
            .connectTimeout(8, TimeUnit.SECONDS)
            .readTimeout(8, TimeUnit.SECONDS)
            .build()
    }
}
