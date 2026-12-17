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
import android.webkit.CookieManager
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
    private const val CHANNEL_MENTIONS = "planrs_mentions"
    private const val CHANNEL_RECURRING = "planrs_recurring"
    private const val CHANNEL_AUTOMATIONS = "planrs_automations"
    private const val CHANNEL_GENERAL = "planrs_general"

    private val httpClient = OkHttpClient.Builder()
        .connectTimeout(5, TimeUnit.SECONDS)
        .readTimeout(5, TimeUnit.SECONDS)
        .build()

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
        forceShow: Boolean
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

        val notification = NotificationCompat.Builder(context, channelId)
            .setSmallIcon(R.drawable.ic_planrs_notification)
            .setContentTitle(title.ifBlank { "planrs" })
            .setContentText(body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .setAutoCancel(true)
            .setContentIntent(pendingIntent)
            .build()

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
        val origin = ServerOriginStore.getOrigin(context) ?: return
        val cookie = try {
            CookieManager.getInstance().getCookie(origin)
        } catch (_: Exception) {
            null
        } ?: return

        CoroutineScope(Dispatchers.IO).launch {
            try {
                val payload = JSONObject().apply {
                    put("id", id)
                    put("dedup_key", tag)
                    if (!kind.isNullOrBlank()) put("kind", kind)
                    if (!title.isNullOrBlank()) put("title", title)
                    if (!body.isNullOrBlank()) put("body", body)
                    if (!documentId.isNullOrBlank()) put("document_id", documentId)
                    if (!blockId.isNullOrBlank()) put("block_id", blockId)
                    if (!createdAt.isNullOrBlank()) put("created_at", createdAt)
                }
                val request = Request.Builder()
                    .url("$origin/api/push/read")
                    .header("Cookie", cookie)
                    .post(payload.toString().toRequestBody("application/json".toMediaType()))
                    .build()
                httpClient.newCall(request).execute().close()
            } catch (_: Exception) {
            }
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
