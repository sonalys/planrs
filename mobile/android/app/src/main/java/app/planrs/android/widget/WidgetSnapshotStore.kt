package app.planrs.android.widget

import android.content.Context
import androidx.datastore.preferences.core.longPreferencesKey
import androidx.glance.appwidget.GlanceAppWidgetManager
import androidx.glance.appwidget.state.updateAppWidgetState
import androidx.glance.state.PreferencesGlanceStateDefinition
import app.planrs.android.push.RecurringScheduleItem
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.concurrent.atomic.AtomicLong

enum class PendingTaskOpKind {
    COMPLETE,
    UNDO;

    companion object {
        fun parse(raw: String?): PendingTaskOpKind {
            return if (raw.equals("UNDO", ignoreCase = true)) UNDO else COMPLETE
        }
    }
}

data class PendingTaskOp(
    val kind: PendingTaskOpKind,
    val docId: String,
    val taskId: String,
    val title: String,
    val occurrenceKey: String,
    val dedupKey: String,
    val completionId: String = "",
    val completedCount: Long = 0L,
    val createdAtMs: Long = 0L
)

data class WidgetDueTask(
    val docId: String,
    val taskId: String,
    val title: String,
    val dueAtMs: Long,
    val url: String,
    val occurrenceKey: String = "",
    val dedupKey: String = "",
    val documentTitle: String = "",
    val status: String = "",
    val completedCount: Long = 0L,
    val lastCompletionId: String = "",
    val scheduleSummary: String = "",
    val scheduleMode: String = "",
    val rotationMode: String = "",
    val assigneeName: String = "",
    val nextAssigneeName: String = "",
    val rotatesToOther: Boolean = false,
    val assigneePool: List<String> = emptyList(),
    val assigneePoolCount: Int = 0,
    val isCompleting: Boolean = false,
    val completingAtMs: Long = 0L,
    val pendingAction: PendingTaskOpKind? = null,
    val syncedAtMs: Long = 0L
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
    val recentNotifications: List<WidgetNotification>,
    val statusMessage: String = "",
    val statusMessageAtMs: Long = 0L,
    val isSyncing: Boolean = false,
    val syncingAtMs: Long = 0L,
    val dueTasksUpdatedAtMs: Long = 0L,
    val dismissedTasks: Map<String, Long> = emptyMap()
)

data class MergedDueTasksResult(
    val tasks: List<WidgetDueTask>,
    val dueTasksUpdatedAtMs: Long,
    val dismissedTasks: Map<String, Long>
)

object WidgetSnapshotStore {
    private const val SNAPSHOT_FILENAME = "widget_snapshot.json"
    private const val PENDING_OPS_FILENAME = "widget_pending_ops.json"
    private const val MAX_JSON_BYTES = 64 * 1024
    private const val MAX_ITEMS = 24
    private const val MAX_PENDING_OPS = 64
    const val STALE_COMPLETING_MS = 15_000L
    const val STALE_SYNCING_MS = 12_000L
    const val STATUS_BANNER_TTL_MS = 60_000L
    const val DISMISSED_TASK_TTL_MS = 5L * 60_000L
    val KEY_WIDGET_REVISION = longPreferencesKey("widget_revision")

    private val storeLock = Any()
    private val revisionCounter = AtomicLong(1L)
    private val _revisionFlow = MutableStateFlow(1L)
    val revisionFlow: StateFlow<Long> = _revisionFlow.asStateFlow()
    private val _manualSyncingFlow = MutableStateFlow(false)
    val manualSyncingFlow: StateFlow<Boolean> = _manualSyncingFlow.asStateFlow()

    fun setManualSyncing(active: Boolean) {
        _manualSyncingFlow.value = active
        bumpRevision()
    }

    fun bumpRevision(): Long {
        val next = revisionCounter.incrementAndGet()
        _revisionFlow.value = next
        return next
    }

    fun snapshotFile(context: Context): File = File(context.filesDir, SNAPSHOT_FILENAME)

    fun pendingOpsFile(context: Context): File = File(context.filesDir, PENDING_OPS_FILENAME)

    fun isTaskChecked(task: WidgetDueTask, nowMs: Long): Boolean {
        return when (task.pendingAction) {
            PendingTaskOpKind.COMPLETE -> true
            PendingTaskOpKind.UNDO -> false
            null -> {
                val busy = task.isCompleting &&
                    (task.completingAtMs <= 0L || nowMs - task.completingAtMs < STALE_COMPLETING_MS)
                val serverDone = task.status == "done" && (task.dueAtMs <= 0L || nowMs < task.dueAtMs)
                if (busy) !serverDone else serverDone
            }
        }
    }

    fun isTaskOverdue(task: WidgetDueTask, nowMs: Long): Boolean {
        if (isTaskChecked(task, nowMs)) return false
        if (task.status == "overdue") return true
        return task.dueAtMs > 0L && nowMs - task.dueAtMs >= 60_000L
    }

    fun isTaskDueNow(task: WidgetDueTask, nowMs: Long): Boolean {
        if (isTaskChecked(task, nowMs)) return false
        return task.dueAtMs in 1..nowMs || task.status == "due" || task.status == "overdue"
    }

    fun sortTasksForWidget(tasks: List<WidgetDueTask>, nowMs: Long): List<WidgetDueTask> {
        return tasks.sortedWith(
            compareBy<WidgetDueTask>(
                { task ->
                    when {
                        isTaskChecked(task, nowMs) -> 3
                        isTaskOverdue(task, nowMs) -> 0
                        isTaskDueNow(task, nowMs) -> 1
                        else -> 2
                    }
                },
                { it.dueAtMs },
                { it.title.lowercase() }
            )
        )
    }

    fun saveRawJson(context: Context, rawJson: String) {
        synchronized(storeLock) {
            saveRawJsonToFile(snapshotFile(context), rawJson)
        }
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
        bumpRevision()
    }

    fun read(context: Context): WidgetSnapshot? = synchronized(storeLock) {
        readFromFile(snapshotFile(context))
    }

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
            val statusMessage = obj.optString("statusMessage", "").trim()
            val statusMessageAtMs = obj.optLong("statusMessageAtMs", 0L)
            val isSyncing = obj.optBoolean("isSyncing", false)
            val syncingAtMs = obj.optLong("syncingAtMs", 0L)
            val dueTasksUpdatedAtMs = obj.optLong("dueTasksUpdatedAtMs", 0L).coerceAtLeast(0L)
            val dismissedObj = obj.optJSONObject("dismissedTasks")
            val dismissedTasks = mutableMapOf<String, Long>()
            if (dismissedObj != null) {
                val keys = dismissedObj.keys()
                while (keys.hasNext()) {
                    val key = keys.next()
                    val ts = dismissedObj.optLong(key, 0L)
                    if (key.isNotBlank() && ts > 0L) {
                        dismissedTasks[key] = ts
                    }
                }
            }

            val dueArr = obj.optJSONArray("dueTasks") ?: JSONArray()
            val dueTasks = mutableListOf<WidgetDueTask>()
            for (i in 0 until minOf(dueArr.length(), MAX_ITEMS)) {
                val item = dueArr.optJSONObject(i) ?: continue
                val title = item.optString("title", "").trim()
                if (title.isEmpty()) continue
                val pendingRaw = item.optString("pendingAction", "").takeIf { it.isNotBlank() && it != "null" }
                dueTasks.add(
                    WidgetDueTask(
                        docId = item.optString("docId", ""),
                        taskId = item.optString("taskId", ""),
                        title = title,
                        dueAtMs = item.optLong("dueAtMs", 0L),
                        url = item.optString("url", "/#/notifications"),
                        occurrenceKey = item.optString("occurrenceKey", ""),
                        dedupKey = item.optString("dedupKey", ""),
                        documentTitle = item.optString("documentTitle", ""),
                        status = item.optString("status", ""),
                        completedCount = item.optLong("completedCount", 0L),
                        lastCompletionId = item.optString("lastCompletionId", ""),
                        scheduleSummary = cleanJsonString(item.optString("scheduleSummary", "")),
                        scheduleMode = cleanJsonString(item.optString("scheduleMode", "")),
                        rotationMode = cleanJsonString(item.optString("rotationMode", "")),
                        assigneeName = cleanJsonString(item.optString("assigneeName", "")),
                        nextAssigneeName = cleanJsonString(item.optString("nextAssigneeName", "")),
                        rotatesToOther = item.optBoolean("rotatesToOther", false),
                        assigneePool = parseStringList(item.optJSONArray("assigneePool")),
                        assigneePoolCount = item.optInt("assigneePoolCount", 0).coerceAtLeast(0),
                        isCompleting = item.optBoolean("isCompleting", false),
                        completingAtMs = item.optLong("completingAtMs", 0L),
                        pendingAction = pendingRaw?.let { PendingTaskOpKind.parse(it) },
                        syncedAtMs = item.optLong("syncedAtMs", 0L).coerceAtLeast(0L)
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
                recentNotifications = recentNotifications,
                statusMessage = statusMessage,
                statusMessageAtMs = statusMessageAtMs,
                isSyncing = isSyncing,
                syncingAtMs = syncingAtMs,
                dueTasksUpdatedAtMs = dueTasksUpdatedAtMs,
                dismissedTasks = dismissedTasks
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
                    if (task.documentTitle.isNotEmpty()) {
                        put("documentTitle", task.documentTitle)
                    }
                    if (task.status.isNotEmpty()) {
                        put("status", task.status)
                    }
                    if (task.completedCount > 0L) {
                        put("completedCount", task.completedCount)
                    }
                    if (task.lastCompletionId.isNotEmpty()) {
                        put("lastCompletionId", task.lastCompletionId)
                    }
                    if (task.scheduleSummary.isNotEmpty()) {
                        put("scheduleSummary", task.scheduleSummary)
                    }
                    if (task.scheduleMode.isNotEmpty()) {
                        put("scheduleMode", task.scheduleMode)
                    }
                    if (task.rotationMode.isNotEmpty()) {
                        put("rotationMode", task.rotationMode)
                    }
                    if (task.assigneeName.isNotEmpty()) {
                        put("assigneeName", task.assigneeName)
                    }
                    if (task.nextAssigneeName.isNotEmpty()) {
                        put("nextAssigneeName", task.nextAssigneeName)
                    }
                    if (task.rotatesToOther) {
                        put("rotatesToOther", true)
                    }
                    if (task.assigneePool.isNotEmpty()) {
                        put("assigneePool", JSONArray(task.assigneePool))
                    }
                    if (task.assigneePoolCount > 0) {
                        put("assigneePoolCount", task.assigneePoolCount)
                    }
                    if (task.isCompleting) {
                        put("isCompleting", true)
                    }
                    if (task.completingAtMs > 0L) {
                        put("completingAtMs", task.completingAtMs)
                    }
                    if (task.pendingAction != null) {
                        put("pendingAction", task.pendingAction.name)
                    }
                    if (task.syncedAtMs > 0L) {
                        put("syncedAtMs", task.syncedAtMs)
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
            if (snapshot.statusMessage.isNotEmpty()) {
                put("statusMessage", snapshot.statusMessage)
                put("statusMessageAtMs", snapshot.statusMessageAtMs)
            }
            if (snapshot.isSyncing) {
                put("isSyncing", true)
                put("syncingAtMs", snapshot.syncingAtMs)
            }
            if (snapshot.dueTasksUpdatedAtMs > 0L) {
                put("dueTasksUpdatedAtMs", snapshot.dueTasksUpdatedAtMs)
            }
            if (snapshot.dismissedTasks.isNotEmpty()) {
                val dismissedJson = JSONObject()
                for ((key, ts) in snapshot.dismissedTasks) {
                    if (key.isNotBlank() && ts > 0L) {
                        dismissedJson.put(key, ts)
                    }
                }
                if (dismissedJson.length() > 0) {
                    put("dismissedTasks", dismissedJson)
                }
            }
        }.toString()
    }

    fun readPendingOps(context: Context): List<PendingTaskOp> = synchronized(storeLock) {
        readPendingOpsFromFile(pendingOpsFile(context))
    }

    fun readPendingOpsFromFile(file: File): List<PendingTaskOp> {
        if (!file.isFile || file.length() <= 0L || file.length() > MAX_JSON_BYTES) return emptyList()
        return try {
            val arr = JSONArray(file.readText(Charsets.UTF_8))
            val out = mutableListOf<PendingTaskOp>()
            for (i in 0 until minOf(arr.length(), MAX_PENDING_OPS)) {
                val item = arr.optJSONObject(i) ?: continue
                val docId = item.optString("docId", "").trim()
                val taskId = item.optString("taskId", "").trim()
                if (docId.isEmpty() || taskId.isEmpty()) continue
                out.add(
                    PendingTaskOp(
                        kind = PendingTaskOpKind.parse(item.optString("kind", "COMPLETE")),
                        docId = docId,
                        taskId = taskId,
                        title = item.optString("title", ""),
                        occurrenceKey = item.optString("occurrenceKey", ""),
                        dedupKey = item.optString("dedupKey", ""),
                        completionId = item.optString("completionId", ""),
                        completedCount = item.optLong("completedCount", 0L),
                        createdAtMs = item.optLong("createdAtMs", 0L)
                    )
                )
            }
            out
        } catch (_: Exception) {
            emptyList()
        }
    }

    fun savePendingOpsToFile(file: File, ops: List<PendingTaskOp>) {
        if (ops.isEmpty()) {
            file.delete()
            bumpRevision()
            return
        }
        val arr = JSONArray()
        for (op in ops.take(MAX_PENDING_OPS)) {
            arr.put(
                JSONObject().apply {
                    put("kind", op.kind.name)
                    put("docId", op.docId)
                    put("taskId", op.taskId)
                    put("title", op.title)
                    put("occurrenceKey", op.occurrenceKey)
                    put("dedupKey", op.dedupKey)
                    if (op.completionId.isNotEmpty()) {
                        put("completionId", op.completionId)
                    }
                    if (op.completedCount > 0L) {
                        put("completedCount", op.completedCount)
                    }
                    put("createdAtMs", op.createdAtMs)
                }
            )
        }
        saveRawJsonToFile(file, arr.toString())
    }

    fun removePendingOp(context: Context, docId: String, taskId: String) {
        synchronized(storeLock) {
            val file = pendingOpsFile(context)
            val remaining = readPendingOpsFromFile(file)
                .filterNot { it.docId == docId && it.taskId == taskId }
            savePendingOpsToFile(file, remaining)
        }
    }

    fun cancelLocalPendingOp(
        context: Context,
        docId: String,
        taskId: String,
        expectedKind: PendingTaskOpKind,
        statusMessage: String,
        nowMs: Long = System.currentTimeMillis()
    ): Boolean {
        synchronized(storeLock) {
            val pendingFile = pendingOpsFile(context)
            val existingOps = readPendingOpsFromFile(pendingFile)
            val hadMatching = existingOps.any {
                it.docId == docId && it.taskId == taskId && it.kind == expectedKind
            }
            if (!hadMatching) return false
            val remaining = existingOps.filterNot { it.docId == docId && it.taskId == taskId }
            savePendingOpsToFile(pendingFile, remaining)

            val snapshot = readFromFile(snapshotFile(context))
            if (snapshot != null) {
                val updatedTasks = snapshot.dueTasks.map { task ->
                    if (task.docId == docId && task.taskId == taskId) {
                        task.copy(
                            isCompleting = false,
                            completingAtMs = 0L,
                            pendingAction = null
                        )
                    } else {
                        task
                    }
                }
                val updated = snapshot.copy(
                    updatedAtMs = nowMs,
                    dueTasks = sortTasksForWidget(updatedTasks, nowMs),
                    statusMessage = statusMessage,
                    statusMessageAtMs = if (statusMessage.isNotEmpty()) nowMs else 0L
                )
                saveRawJsonToFile(snapshotFile(context), serialize(updated))
            }
            return true
        }
    }

    fun applyPendingOverlays(
        snapshot: WidgetSnapshot,
        pending: List<PendingTaskOp>,
        nowMs: Long,
        previousTasks: List<WidgetDueTask> = emptyList()
    ): WidgetSnapshot {
        val opByTask = pending.associateBy { it.docId to it.taskId }
        val presentKeys = HashSet<Pair<String, String>>(snapshot.dueTasks.size)
        val nextTasks = snapshot.dueTasks.map { task ->
            val key = task.docId to task.taskId
            presentKeys.add(key)
            val pendingOp = opByTask[key]
            val stillCompleting = task.isCompleting &&
                (task.completingAtMs <= 0L || nowMs - task.completingAtMs < STALE_COMPLETING_MS)
            when {
                task.isCompleting && stillCompleting -> task.copy(
                    isCompleting = true,
                    completingAtMs = task.completingAtMs,
                    pendingAction = null
                )
                pendingOp != null -> task.copy(
                    isCompleting = false,
                    completingAtMs = 0L,
                    pendingAction = pendingOp.kind
                )
                task.pendingAction != null -> task.copy(
                    pendingAction = null,
                    isCompleting = stillCompleting
                )
                task.isCompleting && !stillCompleting -> task.copy(
                    isCompleting = false,
                    completingAtMs = 0L
                )
                else -> task
            }
        }.toMutableList()
        if (pending.isNotEmpty() && previousTasks.isNotEmpty()) {
            val prevByKey = previousTasks.associateBy { it.docId to it.taskId }
            for (op in pending) {
                val key = op.docId to op.taskId
                if (presentKeys.contains(key)) continue
                val prev = prevByKey[key] ?: continue
                presentKeys.add(key)
                nextTasks.add(
                    prev.copy(
                        isCompleting = false,
                        completingAtMs = 0L,
                        pendingAction = op.kind
                    )
                )
            }
        }
        val activeStatus = if (
            snapshot.statusMessage.isNotEmpty() &&
            snapshot.statusMessageAtMs > 0L &&
            nowMs - snapshot.statusMessageAtMs <= STATUS_BANNER_TTL_MS
        ) {
            snapshot.statusMessage
        } else {
            ""
        }
        val activeSyncing = snapshot.isSyncing &&
            snapshot.syncingAtMs > 0L &&
            nowMs - snapshot.syncingAtMs < STALE_SYNCING_MS
        return snapshot.copy(
            dueTasks = sortTasksForWidget(nextTasks, nowMs).take(MAX_ITEMS),
            statusMessage = activeStatus,
            statusMessageAtMs = if (activeStatus.isEmpty()) 0L else snapshot.statusMessageAtMs,
            isSyncing = activeSyncing,
            syncingAtMs = if (activeSyncing) snapshot.syncingAtMs else 0L
        )
    }

    fun markTaskCompleting(
        snapshot: WidgetSnapshot,
        docId: String,
        taskId: String,
        completing: Boolean,
        nowMs: Long = System.currentTimeMillis()
    ): WidgetSnapshot {
        val updated = snapshot.dueTasks.map { task ->
            if (task.docId == docId && task.taskId == taskId) {
                task.copy(
                    isCompleting = completing,
                    completingAtMs = if (completing) nowMs else 0L
                )
            } else {
                task
            }
        }
        return snapshot.copy(dueTasks = updated)
    }

    fun markTaskPendingOffline(
        snapshot: WidgetSnapshot,
        docId: String,
        taskId: String,
        kind: PendingTaskOpKind,
        statusMessage: String,
        nowMs: Long
    ): WidgetSnapshot {
        val updated = snapshot.dueTasks.map { task ->
            if (task.docId == docId && task.taskId == taskId) {
                task.copy(
                    isCompleting = false,
                    completingAtMs = 0L,
                    pendingAction = kind
                )
            } else {
                task
            }
        }
        return snapshot.copy(
            updatedAtMs = nowMs,
            dueTasks = sortTasksForWidget(updated, nowMs),
            statusMessage = statusMessage,
            statusMessageAtMs = nowMs
        )
    }

    internal fun taskKey(docId: String, taskId: String): String = "$docId:$taskId"

    fun mergeIncomingDueTasks(
        existing: WidgetSnapshot?,
        incomingTasks: List<WidgetDueTask>,
        incomingUpdatedAtMs: Long,
        preserveDueTasks: Boolean,
        nowMs: Long
    ): MergedDueTasksResult {
        val activeDismissed = existing?.dismissedTasks
            ?.filterValues { removedAt -> removedAt > 0L && nowMs - removedAt <= DISMISSED_TASK_TTL_MS }
            ?.toMutableMap()
            ?: mutableMapOf()
        if (preserveDueTasks && existing != null) {
            return MergedDueTasksResult(
                tasks = existing.dueTasks,
                dueTasksUpdatedAtMs = existing.dueTasksUpdatedAtMs,
                dismissedTasks = activeDismissed
            )
        }
        val existingByKey = existing?.dueTasks?.associateBy { it.docId to it.taskId }.orEmpty()
        val seenKeys = HashSet<Pair<String, String>>(incomingTasks.size)
        val merged = mutableListOf<WidgetDueTask>()
        for (incoming in incomingTasks) {
            val pair = incoming.docId to incoming.taskId
            seenKeys.add(pair)
            val keyStr = taskKey(incoming.docId, incoming.taskId)
            val incomingTs = if (incoming.syncedAtMs > 0L) incoming.syncedAtMs else incomingUpdatedAtMs
            val prev = existingByKey[pair]
            if (prev != null && prev.syncedAtMs > 0L && (incomingTs <= 0L || incomingTs < prev.syncedAtMs)) {
                merged.add(prev)
                continue
            }
            if (prev == null) {
                val dismissedAt = activeDismissed[keyStr]
                if (dismissedAt != null && (incomingTs <= 0L || incomingTs < dismissedAt)) {
                    continue
                }
            }
            if (incomingTs > 0L) {
                val dismissedAt = activeDismissed[keyStr]
                if (dismissedAt != null && incomingTs >= dismissedAt) {
                    activeDismissed.remove(keyStr)
                }
            }
            val keepCompleting = prev != null &&
                prev.isCompleting &&
                prev.occurrenceKey == incoming.occurrenceKey &&
                prev.completingAtMs > 0L &&
                nowMs - prev.completingAtMs < STALE_COMPLETING_MS
            val effectiveTs = maxOf(incomingTs, 0L)
            merged.add(
                if (keepCompleting) {
                    incoming.copy(
                        syncedAtMs = effectiveTs,
                        isCompleting = true,
                        completingAtMs = prev.completingAtMs
                    )
                } else {
                    incoming.copy(syncedAtMs = effectiveTs)
                }
            )
        }
        if (existing != null) {
            for (prev in existing.dueTasks) {
                val pair = prev.docId to prev.taskId
                if (seenKeys.contains(pair)) continue
                if (prev.syncedAtMs > 0L && (incomingUpdatedAtMs <= 0L || prev.syncedAtMs > incomingUpdatedAtMs)) {
                    merged.add(prev)
                } else if (incomingUpdatedAtMs > 0L) {
                    activeDismissed[taskKey(prev.docId, prev.taskId)] = incomingUpdatedAtMs
                }
            }
        }
        val nextUpdatedAt = maxOf(existing?.dueTasksUpdatedAtMs ?: 0L, incomingUpdatedAtMs)
        return MergedDueTasksResult(
            tasks = merged,
            dueTasksUpdatedAtMs = nextUpdatedAt,
            dismissedTasks = activeDismissed
        )
    }

    fun applyTaskCompletion(
        snapshot: WidgetSnapshot,
        docId: String,
        taskId: String,
        nextDueAtMs: Long?,
        nextOccurrenceKey: String?,
        nextDedupKey: String?,
        title: String?,
        nowMs: Long,
        assignedToUser: Boolean = true,
        nextStatus: String = "done",
        completedCount: Long = 0L,
        completionId: String = "",
        statusMessage: String = "",
        scheduleSummary: String? = null,
        scheduleMode: String? = null,
        rotationMode: String? = null,
        assigneeName: String? = null,
        nextAssigneeName: String? = null,
        rotatesToOther: Boolean? = null,
        assigneePool: List<String>? = null,
        assigneePoolCount: Int? = null
    ): WidgetSnapshot {
        val nextDismissed = snapshot.dismissedTasks
            .filterValues { removedAt -> removedAt > 0L && nowMs - removedAt <= DISMISSED_TASK_TTL_MS }
            .toMutableMap()
        val keyStr = taskKey(docId, taskId)
        var keptTarget = false
        val nextDue = snapshot.dueTasks.mapNotNull { task ->
            if (task.docId == docId && task.taskId == taskId) {
                val effectiveStatus = nextStatus.ifBlank {
                    if (nextDueAtMs != null && nextDueAtMs > nowMs) "done" else "due"
                }
                if (assignedToUser && nextDueAtMs != null && nextDueAtMs > 0L) {
                    keptTarget = true
                    task.copy(
                        title = title?.takeIf { it.isNotBlank() } ?: task.title,
                        dueAtMs = nextDueAtMs,
                        occurrenceKey = nextOccurrenceKey.orEmpty(),
                        dedupKey = nextDedupKey.orEmpty(),
                        status = effectiveStatus,
                        completedCount = if (completedCount > 0L) completedCount else task.completedCount + 1L,
                        lastCompletionId = completionId.ifBlank { task.lastCompletionId },
                        scheduleSummary = scheduleSummary?.takeIf { it.isNotBlank() } ?: task.scheduleSummary,
                        scheduleMode = scheduleMode?.takeIf { it.isNotBlank() } ?: task.scheduleMode,
                        rotationMode = rotationMode?.takeIf { it.isNotBlank() } ?: task.rotationMode,
                        assigneeName = assigneeName ?: task.assigneeName,
                        nextAssigneeName = nextAssigneeName ?: task.nextAssigneeName,
                        rotatesToOther = rotatesToOther ?: task.rotatesToOther,
                        assigneePool = assigneePool ?: task.assigneePool,
                        assigneePoolCount = assigneePoolCount ?: task.assigneePoolCount,
                        isCompleting = false,
                        completingAtMs = 0L,
                        pendingAction = null,
                        syncedAtMs = nowMs
                    )
                } else {
                    null
                }
            } else {
                task
            }
        }
        if (keptTarget) {
            nextDismissed.remove(keyStr)
        } else {
            nextDismissed[keyStr] = nowMs
        }
        return snapshot.copy(
            updatedAtMs = nowMs,
            dueTasks = sortTasksForWidget(nextDue, nowMs).take(MAX_ITEMS),
            statusMessage = statusMessage,
            statusMessageAtMs = if (statusMessage.isNotEmpty()) nowMs else 0L,
            dueTasksUpdatedAtMs = maxOf(snapshot.dueTasksUpdatedAtMs, nowMs),
            dismissedTasks = nextDismissed
        )
    }

    fun applyTaskUndo(
        snapshot: WidgetSnapshot,
        docId: String,
        taskId: String,
        nextDueAtMs: Long?,
        nextOccurrenceKey: String?,
        nextDedupKey: String?,
        title: String?,
        nowMs: Long,
        assignedToUser: Boolean = true,
        nextStatus: String = "due",
        completedCount: Long = 0L,
        lastCompletionId: String = "",
        statusMessage: String = "",
        scheduleSummary: String? = null,
        scheduleMode: String? = null,
        rotationMode: String? = null,
        assigneeName: String? = null,
        nextAssigneeName: String? = null,
        rotatesToOther: Boolean? = null,
        assigneePool: List<String>? = null,
        assigneePoolCount: Int? = null
    ): WidgetSnapshot {
        val nextDismissed = snapshot.dismissedTasks
            .filterValues { removedAt -> removedAt > 0L && nowMs - removedAt <= DISMISSED_TASK_TTL_MS }
            .toMutableMap()
        val keyStr = taskKey(docId, taskId)
        var keptTarget = false
        val nextDue = snapshot.dueTasks.mapNotNull { task ->
            if (task.docId == docId && task.taskId == taskId) {
                if (assignedToUser && nextDueAtMs != null && nextDueAtMs > 0L) {
                    keptTarget = true
                    task.copy(
                        title = title?.takeIf { it.isNotBlank() } ?: task.title,
                        dueAtMs = nextDueAtMs,
                        occurrenceKey = nextOccurrenceKey.orEmpty(),
                        dedupKey = nextDedupKey.orEmpty(),
                        status = nextStatus.ifBlank { if (nextDueAtMs <= nowMs) "overdue" else "upcoming" },
                        completedCount = completedCount,
                        lastCompletionId = lastCompletionId,
                        scheduleSummary = scheduleSummary?.takeIf { it.isNotBlank() } ?: task.scheduleSummary,
                        scheduleMode = scheduleMode?.takeIf { it.isNotBlank() } ?: task.scheduleMode,
                        rotationMode = rotationMode?.takeIf { it.isNotBlank() } ?: task.rotationMode,
                        assigneeName = assigneeName ?: task.assigneeName,
                        nextAssigneeName = nextAssigneeName ?: task.nextAssigneeName,
                        rotatesToOther = rotatesToOther ?: task.rotatesToOther,
                        assigneePool = assigneePool ?: task.assigneePool,
                        assigneePoolCount = assigneePoolCount ?: task.assigneePoolCount,
                        isCompleting = false,
                        completingAtMs = 0L,
                        pendingAction = null,
                        syncedAtMs = nowMs
                    )
                } else {
                    null
                }
            } else {
                task
            }
        }
        if (keptTarget) {
            nextDismissed.remove(keyStr)
        } else {
            nextDismissed[keyStr] = nowMs
        }
        return snapshot.copy(
            updatedAtMs = nowMs,
            dueTasks = sortTasksForWidget(nextDue, nowMs).take(MAX_ITEMS),
            statusMessage = statusMessage,
            statusMessageAtMs = if (statusMessage.isNotEmpty()) nowMs else 0L,
            dueTasksUpdatedAtMs = maxOf(snapshot.dueTasksUpdatedAtMs, nowMs),
            dismissedTasks = nextDismissed
        )
    }

    fun filterStalePendingOpsAfterAppMerge(
        pending: List<PendingTaskOp>,
        mergedTasks: List<WidgetDueTask>,
        incomingUpdatedAtMs: Long,
        preserveDueTasks: Boolean
    ): List<PendingTaskOp> {
        if (preserveDueTasks || incomingUpdatedAtMs <= 0L || pending.isEmpty()) {
            return pending
        }
        val mergedKeys = mergedTasks.mapTo(HashSet()) { it.docId to it.taskId }
        return pending.filterNot { op ->
            !mergedKeys.contains(op.docId to op.taskId) &&
                incomingUpdatedAtMs > op.createdAtMs
        }
    }

    fun saveFromApp(
        context: Context,
        origin: String,
        rawObj: JSONObject,
        preserveDueTasks: Boolean = false,
        nowMs: Long = System.currentTimeMillis()
    ) {
        synchronized(storeLock) {
            val payload = JSONObject(rawObj.toString()).apply {
                put("serverOrigin", origin)
            }
            val themeObj = rawObj.optJSONObject("theme")
            if (themeObj != null) {
                WidgetThemeStore.saveAppThemeJson(context, themeObj.toString())
            }
            val parsed = parseJson(payload.toString()) ?: return
            val existing = readFromFile(snapshotFile(context))
            val pendingFile = pendingOpsFile(context)
            val pending = readPendingOpsFromFile(pendingFile)
            val mergedDue = mergeIncomingDueTasks(
                existing = existing,
                incomingTasks = parsed.dueTasks,
                incomingUpdatedAtMs = parsed.dueTasksUpdatedAtMs,
                preserveDueTasks = preserveDueTasks,
                nowMs = nowMs
            )
            val effectivePending = filterStalePendingOpsAfterAppMerge(
                pending = pending,
                mergedTasks = mergedDue.tasks,
                incomingUpdatedAtMs = parsed.dueTasksUpdatedAtMs,
                preserveDueTasks = preserveDueTasks
            )
            if (effectivePending.size != pending.size) {
                savePendingOpsToFile(pendingFile, effectivePending)
            }
            val keepBanner = existing != null &&
                existing.statusMessage.isNotEmpty() &&
                existing.statusMessageAtMs > 0L &&
                nowMs - existing.statusMessageAtMs <= STATUS_BANNER_TTL_MS
            val merged = applyPendingOverlays(
                snapshot = parsed.copy(
                    dueTasks = mergedDue.tasks,
                    statusMessage = if (keepBanner) existing.statusMessage else "",
                    statusMessageAtMs = if (keepBanner) existing.statusMessageAtMs else 0L,
                    dueTasksUpdatedAtMs = mergedDue.dueTasksUpdatedAtMs,
                    dismissedTasks = mergedDue.dismissedTasks
                ),
                pending = effectivePending,
                nowMs = nowMs,
                previousTasks = existing?.dueTasks.orEmpty()
            )
            saveRawJsonToFile(snapshotFile(context), serialize(merged))
        }
    }

    fun beginTaskOpOnDisk(
        context: Context,
        kind: PendingTaskOpKind,
        docId: String,
        taskId: String,
        title: String,
        occurrenceKey: String,
        dedupKey: String,
        completionId: String,
        completedCount: Long,
        nowMs: Long = System.currentTimeMillis()
    ): WidgetDueTask? {
        synchronized(storeLock) {
            val snapshot = readFromFile(snapshotFile(context))
            val existingTask = snapshot?.dueTasks?.firstOrNull { it.docId == docId && it.taskId == taskId }
            val resolvedTitle = existingTask?.title?.takeIf { it.isNotBlank() } ?: title
            val resolvedOcc = existingTask?.occurrenceKey?.takeIf { it.isNotBlank() } ?: occurrenceKey
            val resolvedDedup = existingTask?.dedupKey?.takeIf { it.isNotBlank() } ?: dedupKey
            val resolvedCompletionId = existingTask?.lastCompletionId?.takeIf { it.isNotBlank() } ?: completionId
            val resolvedCount = existingTask?.completedCount?.takeIf { it > 0L } ?: completedCount
            val pendingFile = pendingOpsFile(context)
            val ops = readPendingOpsFromFile(pendingFile).toMutableList()
            val op = PendingTaskOp(
                kind = kind,
                docId = docId,
                taskId = taskId,
                title = resolvedTitle,
                occurrenceKey = resolvedOcc,
                dedupKey = resolvedDedup,
                completionId = resolvedCompletionId,
                completedCount = resolvedCount,
                createdAtMs = nowMs
            )
            val idx = ops.indexOfFirst { it.docId == docId && it.taskId == taskId }
            if (idx >= 0) ops[idx] = op else ops.add(op)
            savePendingOpsToFile(pendingFile, ops)

            if (snapshot != null) {
                val updated = markTaskCompleting(snapshot, docId, taskId, true, nowMs)
                saveRawJsonToFile(snapshotFile(context), serialize(updated))
            }
            return existingTask
        }
    }

    fun markTaskPendingOfflineToDisk(
        context: Context,
        docId: String,
        taskId: String,
        kind: PendingTaskOpKind,
        statusMessage: String,
        nowMs: Long = System.currentTimeMillis()
    ) {
        synchronized(storeLock) {
            val existing = readFromFile(snapshotFile(context)) ?: return
            val updated = markTaskPendingOffline(existing, docId, taskId, kind, statusMessage, nowMs)
            saveRawJsonToFile(snapshotFile(context), serialize(updated))
        }
    }

    fun revertTaskOpToDisk(
        context: Context,
        docId: String,
        taskId: String,
        statusMessage: String,
        nowMs: Long = System.currentTimeMillis()
    ) {
        synchronized(storeLock) {
            val pendingFile = pendingOpsFile(context)
            val remaining = readPendingOpsFromFile(pendingFile)
                .filterNot { it.docId == docId && it.taskId == taskId }
            savePendingOpsToFile(pendingFile, remaining)

            val existing = readFromFile(snapshotFile(context)) ?: return
            val updatedTasks = existing.dueTasks.map { task ->
                if (task.docId == docId && task.taskId == taskId) {
                    task.copy(isCompleting = false, completingAtMs = 0L, pendingAction = null)
                } else {
                    task
                }
            }
            val updated = existing.copy(
                dueTasks = sortTasksForWidget(updatedTasks, nowMs),
                statusMessage = statusMessage,
                statusMessageAtMs = if (statusMessage.isNotEmpty()) nowMs else 0L
            )
            saveRawJsonToFile(snapshotFile(context), serialize(updated))
        }
    }

    fun applyTaskCompletionToDisk(
        context: Context,
        docId: String,
        taskId: String,
        nextDueAtMs: Long?,
        nextOccurrenceKey: String?,
        nextDedupKey: String?,
        title: String?,
        assignedToUser: Boolean = true,
        nextStatus: String = "done",
        completedCount: Long = 0L,
        completionId: String = "",
        statusMessage: String = "",
        scheduleSummary: String? = null,
        scheduleMode: String? = null,
        rotationMode: String? = null,
        assigneeName: String? = null,
        nextAssigneeName: String? = null,
        rotatesToOther: Boolean? = null,
        assigneePool: List<String>? = null,
        assigneePoolCount: Int? = null,
        nowMs: Long = System.currentTimeMillis()
    ) {
        synchronized(storeLock) {
            val pendingFile = pendingOpsFile(context)
            val remaining = readPendingOpsFromFile(pendingFile)
                .filterNot { it.docId == docId && it.taskId == taskId }
            savePendingOpsToFile(pendingFile, remaining)

            val existing = readFromFile(snapshotFile(context)) ?: return
            val updated = applyTaskCompletion(
                snapshot = existing,
                docId = docId,
                taskId = taskId,
                nextDueAtMs = nextDueAtMs,
                nextOccurrenceKey = nextOccurrenceKey,
                nextDedupKey = nextDedupKey,
                title = title,
                nowMs = nowMs,
                assignedToUser = assignedToUser,
                nextStatus = nextStatus,
                completedCount = completedCount,
                completionId = completionId,
                statusMessage = statusMessage,
                scheduleSummary = scheduleSummary,
                scheduleMode = scheduleMode,
                rotationMode = rotationMode,
                assigneeName = assigneeName,
                nextAssigneeName = nextAssigneeName,
                rotatesToOther = rotatesToOther,
                assigneePool = assigneePool,
                assigneePoolCount = assigneePoolCount
            )
            saveRawJsonToFile(snapshotFile(context), serialize(updated))
        }
    }

    fun applyTaskUndoToDisk(
        context: Context,
        docId: String,
        taskId: String,
        nextDueAtMs: Long?,
        nextOccurrenceKey: String?,
        nextDedupKey: String?,
        title: String?,
        assignedToUser: Boolean = true,
        nextStatus: String = "due",
        completedCount: Long = 0L,
        lastCompletionId: String = "",
        statusMessage: String = "",
        scheduleSummary: String? = null,
        scheduleMode: String? = null,
        rotationMode: String? = null,
        assigneeName: String? = null,
        nextAssigneeName: String? = null,
        rotatesToOther: Boolean? = null,
        assigneePool: List<String>? = null,
        assigneePoolCount: Int? = null,
        nowMs: Long = System.currentTimeMillis()
    ) {
        synchronized(storeLock) {
            val pendingFile = pendingOpsFile(context)
            val remaining = readPendingOpsFromFile(pendingFile)
                .filterNot { it.docId == docId && it.taskId == taskId }
            savePendingOpsToFile(pendingFile, remaining)

            val existing = readFromFile(snapshotFile(context)) ?: return
            val updated = applyTaskUndo(
                snapshot = existing,
                docId = docId,
                taskId = taskId,
                nextDueAtMs = nextDueAtMs,
                nextOccurrenceKey = nextOccurrenceKey,
                nextDedupKey = nextDedupKey,
                title = title,
                nowMs = nowMs,
                assignedToUser = assignedToUser,
                nextStatus = nextStatus,
                completedCount = completedCount,
                lastCompletionId = lastCompletionId,
                statusMessage = statusMessage,
                scheduleSummary = scheduleSummary,
                scheduleMode = scheduleMode,
                rotationMode = rotationMode,
                assigneeName = assigneeName,
                nextAssigneeName = nextAssigneeName,
                rotatesToOther = rotatesToOther,
                assigneePool = assigneePool,
                assigneePoolCount = assigneePoolCount
            )
            saveRawJsonToFile(snapshotFile(context), serialize(updated))
        }
    }

    fun setSyncing(context: Context, syncing: Boolean, nowMs: Long = System.currentTimeMillis()) {
        synchronized(storeLock) {
            val existing = readFromFile(snapshotFile(context)) ?: return
            val updated = existing.copy(
                isSyncing = syncing,
                syncingAtMs = if (syncing) nowMs else 0L
            )
            saveRawJsonToFile(snapshotFile(context), serialize(updated))
        }
    }

    fun setStatusMessage(context: Context, message: String, nowMs: Long = System.currentTimeMillis()) {
        synchronized(storeLock) {
            val existing = readFromFile(snapshotFile(context)) ?: return
            val updated = existing.copy(
                statusMessage = message,
                statusMessageAtMs = if (message.isNotEmpty()) nowMs else 0L
            )
            saveRawJsonToFile(snapshotFile(context), serialize(updated))
        }
    }

    fun mergeBackgroundCheck(
        context: Context,
        origin: String,
        updatedTasks: List<RecurringScheduleItem>,
        unreadArray: JSONArray,
        nowMs: Long = System.currentTimeMillis(),
        fetchStartedAtMs: Long = nowMs,
        statusMessage: String? = null
    ) {
        synchronized(storeLock) {
            val existing = readFromFile(snapshotFile(context))
            val pending = readPendingOpsFromFile(pendingOpsFile(context))
            val incomingDue = updatedTasks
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
                        documentTitle = it.documentTitle,
                        status = it.status,
                        completedCount = it.completedCount,
                        lastCompletionId = it.lastCompletionId,
                        scheduleSummary = it.scheduleSummary,
                        scheduleMode = it.scheduleMode,
                        rotationMode = it.rotationMode,
                        assigneeName = it.assigneeName,
                        nextAssigneeName = it.nextAssigneeName,
                        rotatesToOther = it.rotatesToOther,
                        assigneePool = it.assigneePool,
                        assigneePoolCount = it.assigneePoolCount,
                        isCompleting = false,
                        completingAtMs = 0L,
                        pendingAction = null,
                        syncedAtMs = fetchStartedAtMs
                    )
                }
            val mergedDue = mergeIncomingDueTasks(
                existing = existing,
                incomingTasks = incomingDue,
                incomingUpdatedAtMs = fetchStartedAtMs,
                preserveDueTasks = false,
                nowMs = nowMs
            )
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
            val effectiveMessage = when {
                statusMessage != null -> statusMessage
                existing != null &&
                    existing.statusMessage.isNotEmpty() &&
                    existing.statusMessageAtMs > 0L &&
                    nowMs - existing.statusMessageAtMs <= STATUS_BANNER_TTL_MS -> existing.statusMessage
                else -> ""
            }
            val effectiveMessageAt = when {
                statusMessage != null && statusMessage.isNotEmpty() -> nowMs
                effectiveMessage.isNotEmpty() -> existing?.statusMessageAtMs ?: nowMs
                else -> 0L
            }
            val base = WidgetSnapshot(
                serverOrigin = origin.ifBlank { existing?.serverOrigin.orEmpty() },
                updatedAtMs = nowMs,
                unreadCount = unreadArray.length(),
                dueTasks = mergedDue.tasks,
                pinnedPages = existing?.pinnedPages.orEmpty(),
                recentNotifications = nextNotifs,
                statusMessage = effectiveMessage,
                statusMessageAtMs = effectiveMessageAt,
                isSyncing = false,
                syncingAtMs = 0L,
                dueTasksUpdatedAtMs = mergedDue.dueTasksUpdatedAtMs,
                dismissedTasks = mergedDue.dismissedTasks
            )
            val merged = applyPendingOverlays(
                snapshot = base,
                pending = pending,
                nowMs = nowMs,
                previousTasks = existing?.dueTasks.orEmpty()
            )
            saveRawJsonToFile(snapshotFile(context), serialize(merged))
        }
    }

    private fun cleanJsonString(raw: String): String {
        val trimmed = raw.trim()
        return if (trimmed.isEmpty() || trimmed == "null") "" else trimmed
    }

    private fun parseStringList(array: JSONArray?): List<String> {
        if (array == null || array.length() == 0) return emptyList()
        val out = mutableListOf<String>()
        for (i in 0 until minOf(array.length(), 8)) {
            val value = cleanJsonString(array.optString(i, ""))
            if (value.isNotEmpty()) out.add(value)
        }
        return out
    }

    fun clear(context: Context) {
        synchronized(storeLock) {
            snapshotFile(context).delete()
            pendingOpsFile(context).delete()
            bumpRevision()
        }
    }

    suspend fun refreshDueTasksWidgets(context: Context) {
        val rev = bumpRevision()
        try {
            val manager = GlanceAppWidgetManager(context)
            val ids = manager.getGlanceIds(DueTasksWidget::class.java)
            val widget = DueTasksWidget()
            for (glanceId in ids) {
                try {
                    updateAppWidgetState(context, PreferencesGlanceStateDefinition, glanceId) { prefs ->
                        prefs.toMutablePreferences().apply {
                            this[KEY_WIDGET_REVISION] = rev
                        }
                    }
                } catch (_: Exception) {
                }
                try {
                    widget.update(context, glanceId)
                } catch (_: Exception) {
                }
            }
        } catch (_: Exception) {
        }
    }

    suspend fun refreshPinnedPagesWidgets(context: Context) {
        val rev = bumpRevision()
        try {
            val manager = GlanceAppWidgetManager(context)
            val ids = manager.getGlanceIds(PinnedPagesWidget::class.java)
            val widget = PinnedPagesWidget()
            for (glanceId in ids) {
                try {
                    updateAppWidgetState(context, PreferencesGlanceStateDefinition, glanceId) { prefs ->
                        prefs.toMutablePreferences().apply {
                            this[KEY_WIDGET_REVISION] = rev
                        }
                    }
                } catch (_: Exception) {
                }
                try {
                    widget.update(context, glanceId)
                } catch (_: Exception) {
                }
            }
        } catch (_: Exception) {
        }
    }

    suspend fun refreshAllWidgets(context: Context) {
        refreshDueTasksWidgets(context)
        refreshPinnedPagesWidgets(context)
    }
}
