package app.planrs.android.push

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import app.planrs.android.MainActivity
import app.planrs.android.R
import app.planrs.android.ServerOriginStore
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.util.concurrent.TimeUnit

object NotificationHelper {
    const val KIND_RECURRING_TASK_DUE = "recurring_task_due"
    const val ACTION_LABEL_COMPLETE = "Complete"
    const val ACTION_LABEL_DISMISS = "Dismiss"

    private const val CHANNEL_MENTIONS = "planrs_mentions"
    private const val CHANNEL_RECURRING = "planrs_recurring"
    private const val CHANNEL_AUTOMATIONS = "planrs_automations"
    private const val CHANNEL_GENERAL = "planrs_general"

    enum class MarkReadOutcome {
        SYNCED,
        DROP,
        UNAUTHORIZED,
        RETRY
    }

    private val httpClient = OkHttpClient.Builder()
        .connectTimeout(4, TimeUnit.SECONDS)
        .readTimeout(5, TimeUnit.SECONDS)
        .callTimeout(6, TimeUnit.SECONDS)
        .build()

    fun shouldShowTaskReminderActions(kind: String?): Boolean {
        return kind?.trim() == KIND_RECURRING_TASK_DUE
    }

    fun canShowCompleteAction(kind: String?, documentId: String?, blockId: String?): Boolean {
        return shouldShowTaskReminderActions(kind) &&
            !documentId.isNullOrBlank() &&
            !blockId.isNullOrBlank()
    }

    fun extractRecurringOccurrenceKey(tag: String?): String? {
        val trimmed = tag?.trim().orEmpty()
        if (!trimmed.startsWith("recurring:")) return null
        val idx = trimmed.lastIndexOf(":count:")
        if (idx < 0) return null
        val candidate = trimmed.substring(idx + 1)
        val rest = candidate.removePrefix("count:")
        val at = rest.indexOf('@')
        if (at <= 0 || at >= rest.length - 1) return null
        val countPart = rest.substring(0, at)
        val duePart = rest.substring(at + 1)
        if (!countPart.all { it in '0'..'9' } || !duePart.all { it in '0'..'9' }) return null
        return candidate
    }

    fun resolveOccurrenceKey(occurrenceKey: String?, tag: String?): String? {
        val explicit = occurrenceKey?.trim()?.takeIf { it.isNotEmpty() && it != "null" }
        return explicit ?: extractRecurringOccurrenceKey(tag)
    }

    fun buildMarkReadPayload(
        id: String?,
        tag: String?,
        kind: String?,
        title: String?,
        body: String?,
        documentId: String?,
        blockId: String?,
        createdAt: String?
    ): JSONObject {
        return JSONObject().apply {
            put("id", id?.trim()?.takeIf { it.isNotEmpty() } ?: JSONObject.NULL)
            put("dedup_key", tag?.trim()?.takeIf { it.isNotEmpty() } ?: JSONObject.NULL)
            if (!kind.isNullOrBlank()) put("kind", kind.trim())
            if (!title.isNullOrBlank()) put("title", title.trim())
            if (!body.isNullOrBlank()) put("body", body.trim())
            if (!documentId.isNullOrBlank()) put("document_id", documentId.trim())
            if (!blockId.isNullOrBlank()) put("block_id", blockId.trim())
            if (!createdAt.isNullOrBlank()) put("created_at", createdAt.trim())
        }
    }

    fun ensureChannels(context: Context) {
        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
        val channels = listOf(
            NotificationChannel(CHANNEL_MENTIONS, "Mentions & Replies", NotificationManager.IMPORTANCE_HIGH),
            NotificationChannel(CHANNEL_RECURRING, "Task Reminders", NotificationManager.IMPORTANCE_DEFAULT),
            NotificationChannel(CHANNEL_AUTOMATIONS, "Automations", NotificationManager.IMPORTANCE_DEFAULT),
            NotificationChannel(CHANNEL_GENERAL, "General", NotificationManager.IMPORTANCE_DEFAULT)
        )
        manager.createNotificationChannels(channels)
    }

    fun showNotification(
        context: Context,
        title: String,
        body: String,
        tag: String,
        url: String,
        id: String?,
        kind: String?,
        documentId: String?,
        blockId: String?,
        createdAt: String?,
        forceShow: Boolean,
        occurrenceKey: String? = null
    ): Boolean {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            val granted = ContextCompat.checkSelfPermission(
                context,
                Manifest.permission.POST_NOTIFICATIONS
            ) == PackageManager.PERMISSION_GRANTED
            if (!granted) return false
        }
        ensureChannels(context)
        val cleanTag = tag.trim().ifEmpty { "planrs:${System.currentTimeMillis()}" }
        if (!forceShow && kind != "test") {
            val notified = PlanrsPushStore.readNotifiedTags(context)
            if (notified.containsKey(cleanTag)) return false
        }

        val sanitizedUrl = sanitizeNotificationUrl(url)
        val openIntent = Intent(context, MainActivity::class.java).apply {
            action = MainActivity.ACTION_OPEN_ROUTE
            data = Uri.parse("planrs://open?route=${Uri.encode(sanitizedUrl)}&tag=${Uri.encode(cleanTag)}")
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_NEW_TASK
            putExtra(MainActivity.EXTRA_ROUTE, sanitizedUrl)
            putExtra(MainActivity.EXTRA_FROM_NOTIFICATION, true)
            if (!id.isNullOrBlank()) putExtra(MainActivity.EXTRA_NOTIFICATION_ID, id)
            putExtra(MainActivity.EXTRA_NOTIFICATION_TAG, cleanTag)
            if (!kind.isNullOrBlank()) putExtra(MainActivity.EXTRA_NOTIFICATION_KIND, kind)
            putExtra(MainActivity.EXTRA_NOTIFICATION_TITLE, title)
            putExtra(MainActivity.EXTRA_NOTIFICATION_BODY, body)
            if (!documentId.isNullOrBlank()) putExtra(MainActivity.EXTRA_NOTIFICATION_DOC_ID, documentId)
            if (!blockId.isNullOrBlank()) putExtra(MainActivity.EXTRA_NOTIFICATION_BLOCK_ID, blockId)
            if (!createdAt.isNullOrBlank()) putExtra(MainActivity.EXTRA_NOTIFICATION_CREATED_AT, createdAt)
        }
        val requestCode = cleanTag.hashCode()
        val pendingIntent = PendingIntent.getActivity(
            context,
            requestCode,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val channelId = when (kind) {
            "mention", "reply", "comment" -> CHANNEL_MENTIONS
            "recurring_task_due" -> CHANNEL_RECURRING
            "automation" -> CHANNEL_AUTOMATIONS
            else -> CHANNEL_GENERAL
        }

        val builder = NotificationCompat.Builder(context, channelId)
            .setSmallIcon(R.drawable.ic_planrs_notification)
            .setContentTitle(title.ifBlank { "planrs" })
            .setContentText(body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .setAutoCancel(true)
            .setContentIntent(pendingIntent)

        if (shouldShowTaskReminderActions(kind)) {
            val effectiveOccurrenceKey = resolveOccurrenceKey(occurrenceKey, cleanTag)
            if (canShowCompleteAction(kind, documentId, blockId)) {
                val completeIntent = NotificationActionReceiver.buildActionIntent(
                    context = context,
                    action = NotificationActionReceiver.ACTION_COMPLETE_TASK,
                    id = id,
                    tag = cleanTag,
                    kind = kind,
                    title = title,
                    body = body,
                    documentId = documentId,
                    blockId = blockId,
                    occurrenceKey = effectiveOccurrenceKey,
                    createdAt = createdAt
                )
                val completePendingIntent = PendingIntent.getBroadcast(
                    context,
                    ("complete:$cleanTag").hashCode(),
                    completeIntent,
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
                )
                builder.addAction(
                    NotificationCompat.Action.Builder(0, ACTION_LABEL_COMPLETE, completePendingIntent)
                        .setShowsUserInterface(false)
                        .build()
                )
            }
            val dismissIntent = NotificationActionReceiver.buildActionIntent(
                context = context,
                action = NotificationActionReceiver.ACTION_DISMISS_NOTIFICATION,
                id = id,
                tag = cleanTag,
                kind = kind,
                title = title,
                body = body,
                documentId = documentId,
                blockId = blockId,
                occurrenceKey = effectiveOccurrenceKey,
                createdAt = createdAt
            )
            val dismissPendingIntent = PendingIntent.getBroadcast(
                context,
                ("dismiss:$cleanTag").hashCode(),
                dismissIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
            builder.addAction(
                NotificationCompat.Action.Builder(0, ACTION_LABEL_DISMISS, dismissPendingIntent)
                    .setSemanticAction(NotificationCompat.Action.SEMANTIC_ACTION_MARK_AS_READ)
                    .setShowsUserInterface(false)
                    .build()
            )
        }

        val notification = builder.build()

        NotificationManagerCompat.from(context).notify(cleanTag, requestCode, notification)
        if (kind != "test") {
            PlanrsPushStore.markTagNotified(context, cleanTag)
        }
        return true
    }

    fun dismissByTag(context: Context, tag: String) {
        NotificationManagerCompat.from(context).cancel(tag, tag.hashCode())
    }

    fun dismissAll(context: Context) {
        NotificationManagerCompat.from(context).cancelAll()
    }

    fun markReadNow(
        context: Context,
        id: String?,
        tag: String?,
        kind: String?,
        title: String?,
        body: String?,
        documentId: String?,
        blockId: String?,
        createdAt: String?
    ): MarkReadOutcome {
        if (kind == "test" || (id.isNullOrBlank() && tag.isNullOrBlank())) {
            return MarkReadOutcome.DROP
        }
        val origin = ServerOriginStore.getOrigin(context) ?: return MarkReadOutcome.DROP
        val cookie = RecurringCheckWorker.sessionCookieFor(origin) ?: return MarkReadOutcome.RETRY
        val payload = buildMarkReadPayload(
            id = id,
            tag = tag,
            kind = kind,
            title = title,
            body = body,
            documentId = documentId,
            blockId = blockId,
            createdAt = createdAt
        )
        val request = Request.Builder()
            .url("$origin/api/push/read")
            .header("Cookie", cookie)
            .post(payload.toString().toRequestBody("application/json".toMediaType()))
            .build()
        return try {
            httpClient.newCall(request).execute().use { response ->
                val raw = response.body.string()
                when {
                    response.code in 200..299 -> MarkReadOutcome.SYNCED
                    PlanrsApiError.isAcknowledgedUnauthenticated(response.code, raw) -> MarkReadOutcome.UNAUTHORIZED
                    PlanrsApiError.isAcknowledgedClientRejection(response.code, raw) -> MarkReadOutcome.DROP
                    else -> MarkReadOutcome.RETRY
                }
            }
        } catch (_: Exception) {
            MarkReadOutcome.RETRY
        }
    }

    fun markReadInBackground(
        context: Context,
        id: String?,
        tag: String?,
        kind: String?,
        title: String?,
        body: String?,
        documentId: String?,
        blockId: String?,
        createdAt: String?
    ) {
        if (kind == "test" || (id.isNullOrBlank() && tag.isNullOrBlank())) return
        val appContext = context.applicationContext
        CoroutineScope(Dispatchers.IO).launch {
            markReadNow(
                context = appContext,
                id = id,
                tag = tag,
                kind = kind,
                title = title,
                body = body,
                documentId = documentId,
                blockId = blockId,
                createdAt = createdAt
            )
        }
    }

    fun sanitizeNotificationUrl(raw: String?): String {
        val trimmed = raw?.trim().orEmpty()
        return when {
            trimmed.startsWith("/#/") -> trimmed
            trimmed.startsWith("#/") -> "/$trimmed"
            else -> "/#/notifications"
        }
    }
}
