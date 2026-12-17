package app.planrs.android.widget

import android.content.Context
import androidx.glance.appwidget.updateAll
import app.planrs.android.push.RecurringScheduleItem
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

data class WidgetDueTask(
    val docId: String,
    val taskId: String,
    val title: String,
    val dueAtMs: Long,
    val url: String,
    val occurrenceKey: String = "",
    val dedupKey: String = "",
    val isCompleting: Boolean = false
)

data class WidgetPinnedPage(
    val docId: String,
    val title: String,
    val icon: String?,
    val url: String
)

data class WidgetNotification(
    val id: String,
    val title: String,
    val body: String,
    val url: String
)

data class WidgetSnapshot(
    val serverOrigin: String,
    val updatedAtMs: Long,
    val unreadCount: Int,
    val dueTasks: List<WidgetDueTask>,
    val pinnedPages: List<WidgetPinnedPage>,
    val recentNotifications: List<WidgetNotification>
)

object WidgetSnapshotStore {
    private const val SNAPSHOT_FILENAME = "widget_snapshot.json"
    private const val MAX_JSON_BYTES = 64 * 1024
    private const val MAX_ITEMS = 12

    fun snapshotFile(context: Context): File = File(context.filesDir, SNAPSHOT_FILENAME)

    fun saveRawJson(context: Context, rawJson: String) {
        saveRawJsonToFile(snapshotFile(context), rawJson)
    }

    fun saveRawJsonToFile(target: File, rawJson: String) {
        if (rawJson.toByteArray(Charsets.UTF_8).size > MAX_JSON_BYTES) return
        val parent = target.parentFile
        if (parent != null && !parent.exists()) parent.mkdirs()
        val tmp = File(target.parentFile, "${target.name}.tmp")
        tmp.writeText(rawJson, Charsets.UTF_8)
        if (!tmp.renameTo(target)) {
            tmp.copyTo(target, overwrite = true)
            tmp.delete()
        }
    }

    fun read(context: Context): WidgetSnapshot? = readFromFile(snapshotFile(context))

    fun readFromFile(file: File): WidgetSnapshot? {
        if (!file.isFile || file.length() <= 0L || file.length() > MAX_JSON_BYTES) return null
        return try {
            parseJson(file.readText(Charsets.UTF_8))
        } catch (_: Exception) {
            null
        }
    }

    fun parseJson(raw: String): WidgetSnapshot? {
        return try {
            val obj = JSONObject(raw)
            val serverOrigin = obj.optString("serverOrigin", "")
            val updatedAtMs = obj.optLong("updatedAtMs", 0L)
            val unreadCount = obj.optInt("unreadCount", 0).coerceAtLeast(0)

            val dueArr = obj.optJSONArray("dueTasks") ?: JSONArray()
            val dueTasks = mutableListOf<WidgetDueTask>()
            for (i in 0 until minOf(dueArr.length(), MAX_ITEMS)) {
                val item = dueArr.optJSONObject(i) ?: continue
                val title = item.optString("title", "").trim()
                if (title.isEmpty()) continue
                dueTasks.add(
                    WidgetDueTask(
                        docId = item.optString("docId", ""),
                        taskId = item.optString("taskId", ""),
                        title = title,
                        dueAtMs = item.optLong("dueAtMs", 0L),
                        url = item.optString("url", "/#/notifications"),
                        occurrenceKey = item.optString("occurrenceKey", ""),
                        dedupKey = item.optString("dedupKey", ""),
                        isCompleting = item.optBoolean("isCompleting", false)
                    )
                )
            }

            val pinnedArr = obj.optJSONArray("pinnedPages") ?: JSONArray()
            val pinnedPages = mutableListOf<WidgetPinnedPage>()
            for (i in 0 until minOf(pinnedArr.length(), MAX_ITEMS)) {
                val item = pinnedArr.optJSONObject(i) ?: continue
                val docId = item.optString("docId", "")
                val title = item.optString("title", "").trim()
                if (docId.isEmpty() || title.isEmpty()) continue
                val icon = item.optString("icon", "").takeIf { it.isNotBlank() && it != "null" }
                pinnedPages.add(
                    WidgetPinnedPage(
                        docId = docId,
                        title = title,
                        icon = icon,
                        url = item.optString("url", "/#/p/$docId")
                    )
                )
            }

            val notifArr = obj.optJSONArray("recentNotifications") ?: JSONArray()
            val recentNotifications = mutableListOf<WidgetNotification>()
            for (i in 0 until minOf(notifArr.length(), MAX_ITEMS)) {
                val item = notifArr.optJSONObject(i) ?: continue
                val title = item.optString("title", "").trim()
                if (title.isEmpty()) continue
                recentNotifications.add(
                    WidgetNotification(
                        id = item.optString("id", ""),
                        title = title,
                        body = item.optString("body", ""),
                        url = item.optString("url", "/#/notifications")
                    )
                )
            }

            WidgetSnapshot(
                serverOrigin = serverOrigin,
                updatedAtMs = updatedAtMs,
                unreadCount = unreadCount,
                dueTasks = dueTasks,
                pinnedPages = pinnedPages,
                recentNotifications = recentNotifications
            )
        } catch (_: Exception) {
            null
        }
    }

    fun serialize(snapshot: WidgetSnapshot): String {
        val dueTasks = JSONArray()
        for (task in snapshot.dueTasks.take(MAX_ITEMS)) {
            dueTasks.put(
                JSONObject().apply {
                    put("docId", task.docId)
                    put("taskId", task.taskId)
                    put("title", task.title)
                    put("dueAtMs", task.dueAtMs)
                    put("url", task.url)
                    if (task.occurrenceKey.isNotEmpty()) {
                        put("occurrenceKey", task.occurrenceKey)
                    }
                    if (task.dedupKey.isNotEmpty()) {
                        put("dedupKey", task.dedupKey)
                    }
                    if (task.isCompleting) {
                        put("isCompleting", true)
                    }
                }
            )
        }
        val pinnedPages = JSONArray()
        for (page in snapshot.pinnedPages.take(MAX_ITEMS)) {
            pinnedPages.put(
                JSONObject().apply {
                    put("docId", page.docId)
                    put("title", page.title)
                    put("icon", page.icon ?: JSONObject.NULL)
                    put("url", page.url)
                }
            )
        }
        val recentNotifications = JSONArray()
        for (notif in snapshot.recentNotifications.take(MAX_ITEMS)) {
            recentNotifications.put(
                JSONObject().apply {
                    put("id", notif.id)
                    put("title", notif.title)
                    put("body", notif.body)
                    put("url", notif.url)
                }
            )
        }
        return JSONObject().apply {
            put("serverOrigin", snapshot.serverOrigin)
            put("updatedAtMs", snapshot.updatedAtMs)
            put("unreadCount", snapshot.unreadCount)
            put("dueTasks", dueTasks)
            put("pinnedPages", pinnedPages)
            put("recentNotifications", recentNotifications)
        }.toString()
    }

    fun markTaskCompleting(
        snapshot: WidgetSnapshot,
        docId: String,
        taskId: String,
        completing: Boolean
    ): WidgetSnapshot {
        val updated = snapshot.dueTasks.map { task ->
            if (task.docId == docId && task.taskId == taskId) {
                task.copy(isCompleting = completing)
            } else {
                task
            }
        }
        return snapshot.copy(dueTasks = updated)
    }

    fun applyTaskCompletion(
        snapshot: WidgetSnapshot,
        docId: String,
        taskId: String,
        nextDueAtMs: Long?,
        nextOccurrenceKey: String?,
        nextDedupKey: String?,
        title: String?,
        nowMs: Long
    ): WidgetSnapshot {
        val nextDue = snapshot.dueTasks.mapNotNull { task ->
            if (task.docId == docId && task.taskId == taskId) {
                if (nextDueAtMs != null && nextDueAtMs > 0L) {
                    task.copy(
                        title = title?.takeIf { it.isNotBlank() } ?: task.title,
                        dueAtMs = nextDueAtMs,
                        occurrenceKey = nextOccurrenceKey.orEmpty(),
                        dedupKey = nextDedupKey.orEmpty(),
                        isCompleting = false
                    )
                } else {
                    null
                }
            } else {
                task
            }
        }.sortedBy { it.dueAtMs }.take(MAX_ITEMS)
        return snapshot.copy(
            updatedAtMs = nowMs,
            dueTasks = nextDue
        )
    }

    fun setTaskCompleting(context: Context, docId: String, taskId: String, completing: Boolean): Boolean {
        val existing = read(context) ?: return false
        val updated = markTaskCompleting(existing, docId, taskId, completing)
        saveRawJson(context, serialize(updated))
        return true
    }

    fun applyTaskCompletionToDisk(
        context: Context,
        docId: String,
        taskId: String,
        nextDueAtMs: Long?,
        nextOccurrenceKey: String?,
        nextDedupKey: String?,
        title: String?,
        nowMs: Long = System.currentTimeMillis()
    ) {
        val existing = read(context) ?: return
        val updated = applyTaskCompletion(
            snapshot = existing,
            docId = docId,
            taskId = taskId,
            nextDueAtMs = nextDueAtMs,
            nextOccurrenceKey = nextOccurrenceKey,
            nextDedupKey = nextDedupKey,
            title = title,
            nowMs = nowMs
        )
        saveRawJson(context, serialize(updated))
    }

    fun mergeBackgroundCheck(
        context: Context,
        updatedTasks: List<RecurringScheduleItem>,
        unreadArray: JSONArray,
        nowMs: Long = System.currentTimeMillis()
    ) {
        val existing = read(context) ?: return
        val nextDue = updatedTasks
            .sortedBy { it.dueAtMs }
            .take(MAX_ITEMS)
            .map {
                WidgetDueTask(
                    docId = it.docId,
                    taskId = it.taskId,
                    title = it.title,
                    dueAtMs = it.dueAtMs,
                    url = it.url,
                    occurrenceKey = it.occurrenceKey,
                    dedupKey = it.dedupKey,
                    isCompleting = false
                )
            }
        val nextNotifs = mutableListOf<WidgetNotification>()
        for (i in 0 until minOf(unreadArray.length(), MAX_ITEMS)) {
            val item = unreadArray.optJSONObject(i) ?: continue
            val title = item.optString("title", "").trim()
            if (title.isEmpty()) continue
            nextNotifs.add(
                WidgetNotification(
                    id = item.optString("id", ""),
                    title = title,
                    body = item.optString("body", ""),
                    url = item.optString("url", "/#/notifications")
                )
            )
        }
        val merged = existing.copy(
            updatedAtMs = nowMs,
            unreadCount = unreadArray.length(),
            dueTasks = nextDue,
            recentNotifications = nextNotifs
        )
        saveRawJson(context, serialize(merged))
    }

    fun clear(context: Context) {
        snapshotFile(context).delete()
    }

    suspend fun refreshAllWidgets(context: Context) {
        try {
            DueTasksWidget().updateAll(context)
        } catch (_: Exception) {
        }
        try {
            PinnedPagesWidget().updateAll(context)
        } catch (_: Exception) {
        }
    }
}
