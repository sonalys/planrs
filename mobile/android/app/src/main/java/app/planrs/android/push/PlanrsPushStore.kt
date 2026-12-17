package app.planrs.android.push

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject

data class RecurringScheduleItem(
    val docId: String,
    val taskId: String,
    val title: String,
    val dueAtMs: Long,
    val occurrenceKey: String,
    val dedupKey: String,
    val url: String,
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
    val assigneePoolCount: Int = 0
)

data class StoredRecurringSchedule(
    val userId: String,
    val updatedAt: Long,
    val items: List<RecurringScheduleItem>
)

object PlanrsPushStore {
    const val PUSH_INSTANCE = "planrs-default"

    private const val PREFS_NAME = "planrs_push_prefs"
    private const val KEY_ENDPOINT = "push_endpoint"
    private const val KEY_VAPID = "vapid_public_key"
    private const val KEY_SCHEDULE = "recurring_schedule"
    private const val KEY_NOTIFIED_TAGS = "notified_tags"
    private const val KEY_LAST_SYNC = "last_verify_sync_at"
    private const val MAX_NOTIFIED_TAGS = 200
    private const val NOTIFIED_TAG_TTL_MS = 30L * 24L * 60L * 60L * 1000L

    fun getEndpoint(context: Context): String? {
        return context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .getString(KEY_ENDPOINT, null)
            ?.takeIf { it.isNotBlank() }
    }

    fun saveEndpoint(context: Context, endpoint: String?) {
        val editor = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).edit()
        if (endpoint.isNullOrBlank()) editor.remove(KEY_ENDPOINT) else editor.putString(KEY_ENDPOINT, endpoint)
        editor.apply()
    }

    fun saveVapidKey(context: Context, vapidKey: String?) {
        val editor = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).edit()
        if (vapidKey.isNullOrBlank()) editor.remove(KEY_VAPID) else editor.putString(KEY_VAPID, vapidKey)
        editor.apply()
    }

    fun clearSubscription(context: Context) {
        context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .edit()
            .remove(KEY_ENDPOINT)
            .remove(KEY_VAPID)
            .apply()
    }

    fun saveRecurringSchedule(context: Context, rawJson: String?) {
        val editor = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).edit()
        if (rawJson.isNullOrBlank()) editor.remove(KEY_SCHEDULE) else editor.putString(KEY_SCHEDULE, rawJson)
        editor.apply()
    }

    fun readRecurringSchedule(context: Context): StoredRecurringSchedule? {
        val raw = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .getString(KEY_SCHEDULE, null) ?: return null
        return parseSchedule(raw)
    }

    fun parseSchedule(raw: String): StoredRecurringSchedule? {
        return try {
            val obj = JSONObject(raw)
            val userId = obj.optString("userId", "")
            val updatedAt = obj.optLong("updatedAt", 0L)
            val arr = obj.optJSONArray("items") ?: JSONArray()
            val items = mutableListOf<RecurringScheduleItem>()
            for (i in 0 until arr.length()) {
                val item = arr.optJSONObject(i) ?: continue
                val docId = item.optString("docId", "")
                val taskId = item.optString("taskId", "")
                val dedupKey = item.optString("dedupKey", "")
                if (docId.isEmpty() || taskId.isEmpty() || dedupKey.isEmpty()) continue
                items.add(
                    RecurringScheduleItem(
                        docId = docId,
                        taskId = taskId,
                        title = item.optString("title", "Due task"),
                        dueAtMs = item.optLong("dueAtMs", 0L),
                        occurrenceKey = item.optString("occurrenceKey", ""),
                        dedupKey = dedupKey,
                        url = item.optString("url", "/#/notifications"),
                        documentTitle = item.optString("documentTitle", ""),
                        status = item.optString("status", ""),
                        completedCount = item.optLong("completedCount", 0L),
                        lastCompletionId = item.optString("lastCompletionId", ""),
                        scheduleSummary = item.optString("scheduleSummary", ""),
                        scheduleMode = item.optString("scheduleMode", ""),
                        rotationMode = item.optString("rotationMode", ""),
                        assigneeName = cleanJsonString(item.optString("assigneeName", "")),
                        nextAssigneeName = cleanJsonString(item.optString("nextAssigneeName", "")),
                        rotatesToOther = item.optBoolean("rotatesToOther", false),
                        assigneePool = parseStringList(item.optJSONArray("assigneePool")),
                        assigneePoolCount = item.optInt("assigneePoolCount", 0).coerceAtLeast(0)
                    )
                )
            }
            StoredRecurringSchedule(userId = userId, updatedAt = updatedAt, items = items)
        } catch (_: Exception) {
            null
        }
    }

    fun serializeSchedule(schedule: StoredRecurringSchedule): String {
        val items = JSONArray()
        for (item in schedule.items) {
            items.put(
                JSONObject().apply {
                    put("docId", item.docId)
                    put("taskId", item.taskId)
                    put("title", item.title)
                    put("dueAtMs", item.dueAtMs)
                    put("occurrenceKey", item.occurrenceKey)
                    put("dedupKey", item.dedupKey)
                    put("url", item.url)
                    if (item.documentTitle.isNotEmpty()) {
                        put("documentTitle", item.documentTitle)
                    }
                    if (item.status.isNotEmpty()) {
                        put("status", item.status)
                    }
                    if (item.completedCount > 0L) {
                        put("completedCount", item.completedCount)
                    }
                    if (item.lastCompletionId.isNotEmpty()) {
                        put("lastCompletionId", item.lastCompletionId)
                    }
                    if (item.scheduleSummary.isNotEmpty()) {
                        put("scheduleSummary", item.scheduleSummary)
                    }
                    if (item.scheduleMode.isNotEmpty()) {
                        put("scheduleMode", item.scheduleMode)
                    }
                    if (item.rotationMode.isNotEmpty()) {
                        put("rotationMode", item.rotationMode)
                    }
                    if (item.assigneeName.isNotEmpty()) {
                        put("assigneeName", item.assigneeName)
                    }
                    if (item.nextAssigneeName.isNotEmpty()) {
                        put("nextAssigneeName", item.nextAssigneeName)
                    }
                    if (item.rotatesToOther) {
                        put("rotatesToOther", true)
                    }
                    if (item.assigneePool.isNotEmpty()) {
                        put("assigneePool", JSONArray(item.assigneePool))
                    }
                    if (item.assigneePoolCount > 0) {
                        put("assigneePoolCount", item.assigneePoolCount)
                    }
                }
            )
        }
        return JSONObject().apply {
            put("userId", schedule.userId)
            put("updatedAt", schedule.updatedAt)
            put("items", items)
        }.toString()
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

    fun readNotifiedTags(context: Context, nowMs: Long = System.currentTimeMillis()): MutableMap<String, Long> {
        val raw = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .getString(KEY_NOTIFIED_TAGS, null) ?: return mutableMapOf()
        val out = mutableMapOf<String, Long>()
        try {
            val obj = JSONObject(raw)
            val keys = obj.keys()
            while (keys.hasNext()) {
                val key = keys.next()
                val ts = obj.optLong(key, 0L)
                if (ts > 0L && nowMs - ts <= NOTIFIED_TAG_TTL_MS) {
                    out[key] = ts
                }
            }
        } catch (_: Exception) {
        }
        return out
    }

    fun markTagNotified(context: Context, tag: String, nowMs: Long = System.currentTimeMillis()) {
        if (tag.isBlank()) return
        val existing = readNotifiedTags(context, nowMs)
        existing[tag] = nowMs
        val pruned = existing.entries
            .sortedByDescending { it.value }
            .take(MAX_NOTIFIED_TAGS)
        val obj = JSONObject()
        for ((k, v) in pruned) {
            obj.put(k, v)
        }
        context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .edit()
            .putString(KEY_NOTIFIED_TAGS, obj.toString())
            .apply()
    }

    fun getLastVerifySyncAt(context: Context): Long {
        return context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .getLong(KEY_LAST_SYNC, 0L)
    }

    fun setLastVerifySyncAt(context: Context, timestampMs: Long) {
        context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .edit()
            .putLong(KEY_LAST_SYNC, timestampMs)
            .apply()
    }

    fun clearAll(context: Context) {
        context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .edit()
            .clear()
            .apply()
    }
}
