package app.planrs.android.push

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.net.Uri
import app.planrs.android.MainActivity
import app.planrs.android.PlanrsBridgePlugin
import app.planrs.android.widget.WidgetCompleteTaskAction
import app.planrs.android.widget.WidgetSnapshotStore
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch

data class NotificationActionRequest(
    val action: String,
    val id: String?,
    val tag: String,
    val kind: String?,
    val title: String?,
    val body: String?,
    val documentId: String?,
    val blockId: String?,
    val occurrenceKey: String?,
    val createdAt: String?
)

class NotificationActionReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent?) {
        val request = parseIntent(intent) ?: return
        val appContext = context.applicationContext
        if (request.tag.isNotBlank()) {
            NotificationHelper.dismissByTag(appContext, request.tag)
            if (request.kind != "test") {
                PlanrsPushStore.markTagNotified(appContext, request.tag)
            }
        }

        val pendingResult = goAsync()
        CoroutineScope(Dispatchers.IO).launch {
            try {
                handleAction(appContext, request)
            } finally {
                pendingResult.finish()
            }
        }
    }

    private suspend fun handleAction(context: Context, request: NotificationActionRequest) {
        when (request.action) {
            ACTION_COMPLETE_TASK -> {
                val docId = request.documentId.orEmpty()
                val taskId = request.blockId.orEmpty()
                if (docId.isBlank() || taskId.isBlank()) {
                    handleDismiss(context, request)
                    return
                }
                val effectiveOccurrenceKey = NotificationHelper.resolveOccurrenceKey(
                    request.occurrenceKey,
                    request.tag
                ).orEmpty()
                val result = WidgetCompleteTaskAction.executeTaskAction(
                    context = context,
                    docId = docId,
                    taskId = taskId,
                    occurrenceKey = effectiveOccurrenceKey,
                    dedupKey = request.tag,
                    completionId = "",
                    completedCount = 0L,
                    actionMode = WidgetCompleteTaskAction.ACTION_COMPLETE,
                    useShortCallTimeout = true
                )
                if (
                    result == WidgetCompleteTaskAction.TaskActionResult.SYNCED ||
                    result == WidgetCompleteTaskAction.TaskActionResult.QUEUED_OFFLINE ||
                    result == WidgetCompleteTaskAction.TaskActionResult.CANCELLED_LOCAL
                ) {
                    if (result == WidgetCompleteTaskAction.TaskActionResult.SYNCED) {
                        PlanrsPushStore.removePendingRead(context, request.id, request.tag)
                    }
                    PlanrsBridgePlugin.deliverNotificationDismissed(request.id, request.tag)
                }
            }
            ACTION_DISMISS_NOTIFICATION -> {
                handleDismiss(context, request)
            }
        }
    }

    private suspend fun handleDismiss(context: Context, request: NotificationActionRequest) {
        when (
            NotificationHelper.markReadNow(
                context = context,
                id = request.id,
                tag = request.tag.ifBlank { null },
                kind = request.kind,
                title = request.title,
                body = request.body,
                documentId = request.documentId,
                blockId = request.blockId,
                createdAt = request.createdAt
            )
        ) {
            NotificationHelper.MarkReadOutcome.SYNCED,
            NotificationHelper.MarkReadOutcome.DROP -> {
                PlanrsPushStore.removePendingRead(context, request.id, request.tag)
                PlanrsBridgePlugin.deliverNotificationDismissed(request.id, request.tag)
            }
            NotificationHelper.MarkReadOutcome.UNAUTHORIZED -> {
                PlanrsPushStore.saveRecurringSchedule(context, null)
                PlanrsPushStore.clearPendingReads(context)
                WidgetSnapshotStore.clear(context)
                WidgetSnapshotStore.refreshAllWidgets(context)
                RecurringCheckWorker.cancelAll(context)
            }
            NotificationHelper.MarkReadOutcome.RETRY -> {
                PlanrsPushStore.addPendingRead(
                    context,
                    PendingNotificationRead(
                        id = request.id.orEmpty(),
                        dedupKey = request.tag,
                        kind = request.kind.orEmpty(),
                        title = request.title.orEmpty(),
                        body = request.body.orEmpty(),
                        documentId = request.documentId.orEmpty(),
                        blockId = request.blockId.orEmpty(),
                        createdAt = request.createdAt.orEmpty(),
                        createdAtMs = System.currentTimeMillis()
                    )
                )
                RecurringCheckWorker.enqueuePendingSync(context)
                PlanrsBridgePlugin.deliverNotificationDismissed(request.id, request.tag)
            }
        }
    }

    companion object {
        const val ACTION_COMPLETE_TASK = "app.planrs.android.ACTION_COMPLETE_TASK"
        const val ACTION_DISMISS_NOTIFICATION = "app.planrs.android.ACTION_DISMISS_NOTIFICATION"
        const val EXTRA_NOTIFICATION_OCCURRENCE_KEY = "planrs_notification_occurrence_key"

        fun buildActionIntent(
            context: Context,
            action: String,
            id: String?,
            tag: String,
            kind: String?,
            title: String?,
            body: String?,
            documentId: String?,
            blockId: String?,
            occurrenceKey: String?,
            createdAt: String?
        ): Intent {
            val actionSegment = if (action == ACTION_COMPLETE_TASK) "complete" else "dismiss"
            return Intent(context, NotificationActionReceiver::class.java).apply {
                this.action = action
                data = Uri.parse("planrs://notification-action/$actionSegment?tag=${Uri.encode(tag)}")
                if (!id.isNullOrBlank()) putExtra(MainActivity.EXTRA_NOTIFICATION_ID, id)
                if (tag.isNotBlank()) putExtra(MainActivity.EXTRA_NOTIFICATION_TAG, tag)
                if (!kind.isNullOrBlank()) putExtra(MainActivity.EXTRA_NOTIFICATION_KIND, kind)
                if (!title.isNullOrBlank()) putExtra(MainActivity.EXTRA_NOTIFICATION_TITLE, title)
                if (!body.isNullOrBlank()) putExtra(MainActivity.EXTRA_NOTIFICATION_BODY, body)
                if (!documentId.isNullOrBlank()) putExtra(MainActivity.EXTRA_NOTIFICATION_DOC_ID, documentId)
                if (!blockId.isNullOrBlank()) putExtra(MainActivity.EXTRA_NOTIFICATION_BLOCK_ID, blockId)
                if (!occurrenceKey.isNullOrBlank()) putExtra(EXTRA_NOTIFICATION_OCCURRENCE_KEY, occurrenceKey)
                if (!createdAt.isNullOrBlank()) putExtra(MainActivity.EXTRA_NOTIFICATION_CREATED_AT, createdAt)
            }
        }

        fun parseActionFields(
            action: String?,
            id: String?,
            tag: String?,
            kind: String?,
            title: String?,
            body: String?,
            documentId: String?,
            blockId: String?,
            occurrenceKey: String?,
            createdAt: String?
        ): NotificationActionRequest? {
            if (action != ACTION_COMPLETE_TASK && action != ACTION_DISMISS_NOTIFICATION) {
                return null
            }
            val cleanId = id?.trim()?.takeIf { it.isNotEmpty() && it != "null" }
            val cleanTag = tag?.trim()?.takeIf { it.isNotEmpty() && it != "null" }.orEmpty()
            val cleanDoc = documentId?.trim()?.takeIf { it.isNotEmpty() && it != "null" }
            val cleanBlock = blockId?.trim()?.takeIf { it.isNotEmpty() && it != "null" }
            if (cleanId == null && cleanTag.isEmpty() && (cleanDoc == null || cleanBlock == null)) {
                return null
            }
            return NotificationActionRequest(
                action = action,
                id = cleanId,
                tag = cleanTag,
                kind = kind?.trim()?.takeIf { it.isNotEmpty() && it != "null" },
                title = title?.trim()?.takeIf { it.isNotEmpty() && it != "null" },
                body = body?.trim()?.takeIf { it.isNotEmpty() && it != "null" },
                documentId = cleanDoc,
                blockId = cleanBlock,
                occurrenceKey = NotificationHelper.resolveOccurrenceKey(occurrenceKey, cleanTag),
                createdAt = createdAt?.trim()?.takeIf { it.isNotEmpty() && it != "null" }
            )
        }

        private fun parseIntent(intent: Intent?): NotificationActionRequest? {
            if (intent == null) return null
            val tagFromData = intent.data?.getQueryParameter("tag")
            return parseActionFields(
                action = intent.action,
                id = intent.getStringExtra(MainActivity.EXTRA_NOTIFICATION_ID),
                tag = intent.getStringExtra(MainActivity.EXTRA_NOTIFICATION_TAG) ?: tagFromData,
                kind = intent.getStringExtra(MainActivity.EXTRA_NOTIFICATION_KIND),
                title = intent.getStringExtra(MainActivity.EXTRA_NOTIFICATION_TITLE),
                body = intent.getStringExtra(MainActivity.EXTRA_NOTIFICATION_BODY),
                documentId = intent.getStringExtra(MainActivity.EXTRA_NOTIFICATION_DOC_ID),
                blockId = intent.getStringExtra(MainActivity.EXTRA_NOTIFICATION_BLOCK_ID),
                occurrenceKey = intent.getStringExtra(EXTRA_NOTIFICATION_OCCURRENCE_KEY),
                createdAt = intent.getStringExtra(MainActivity.EXTRA_NOTIFICATION_CREATED_AT)
            )
        }
    }
}
