package app.planrs.android.widget

import android.appwidget.AppWidgetManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.glance.ColorFilter
import androidx.glance.GlanceId
import androidx.glance.GlanceModifier
import androidx.glance.GlanceTheme
import androidx.glance.Image
import androidx.glance.ImageProvider
import androidx.glance.action.actionParametersOf
import androidx.glance.action.clickable
import androidx.glance.appwidget.GlanceAppWidget
import androidx.glance.appwidget.GlanceAppWidgetReceiver
import androidx.glance.appwidget.action.actionRunCallback
import androidx.glance.appwidget.action.actionStartActivity
import androidx.glance.appwidget.cornerRadius
import androidx.glance.appwidget.lazy.LazyColumn
import androidx.glance.appwidget.lazy.itemsIndexed
import androidx.glance.appwidget.provideContent
import androidx.glance.background
import androidx.glance.color.ColorProvider
import androidx.glance.layout.Alignment
import androidx.glance.layout.Box
import androidx.glance.layout.Column
import androidx.glance.layout.Row
import androidx.glance.layout.Spacer
import androidx.glance.layout.fillMaxSize
import androidx.glance.layout.fillMaxWidth
import androidx.glance.layout.height
import androidx.glance.layout.padding
import androidx.glance.layout.size
import androidx.glance.layout.width
import androidx.glance.text.FontWeight
import androidx.glance.text.Text
import androidx.glance.text.TextDecoration
import androidx.glance.text.TextStyle
import app.planrs.android.MainActivity
import app.planrs.android.R
import app.planrs.android.push.RecurringCheckWorker
import java.text.SimpleDateFormat
import java.util.Calendar
import java.util.Date
import java.util.Locale
import kotlin.math.roundToLong

internal enum class WidgetTaskVisualState {
    OVERDUE,
    DUE_NOW,
    UPCOMING,
    DONE,
    PENDING_COMPLETE,
    PENDING_UNDO
}

private object WidgetPalette {
    val overdueCardBg = ColorProvider(day = Color(0xFFFDF2F2), night = Color(0xFF311E1C))
    val overdueBadgeBg = ColorProvider(day = Color(0xFFFDE8E7), night = Color(0xFF471C17))
    val overdueFg = ColorProvider(day = Color(0xFFB42318), night = Color(0xFFFF9B91))

    val dueCardBg = ColorProvider(day = Color(0xFFFEF7E5), night = Color(0xFF302815))
    val dueBadgeBg = ColorProvider(day = Color(0xFFFDF1D8), night = Color(0xFF423314))
    val dueFg = ColorProvider(day = Color(0xFF8C580A), night = Color(0xFFF0C374))

    val doneCardBg = ColorProvider(day = Color(0xFFF2FAF5), night = Color(0xFF1D2B24))
    val doneBadgeBg = ColorProvider(day = Color(0xFFE5F5EC), night = Color(0xFF123226))
    val doneFg = ColorProvider(day = Color(0xFF0F7B4F), night = Color(0xFF7CD8A7))

    val pendingBadgeBg = ColorProvider(day = Color(0xFFE7F0FB), night = Color(0xFF1F2D40))
    val pendingFg = ColorProvider(day = Color(0xFF1A6FC7), night = Color(0xFF6EA8FF))

    val upcomingCardBg = ColorProvider(day = Color(0xFFF6F6F3), night = Color(0xFF2B2B29))
    val upcomingBadgeBg = ColorProvider(day = Color(0xFFE9E9E4), night = Color(0xFF383835))
    val upcomingFg = ColorProvider(day = Color(0xFF676662), night = Color(0xFFA1A19E))
    val checkboxOutline = ColorProvider(day = Color(0xFF9C9B96), night = Color(0xFF7A7A75))
}

class DueTasksWidgetReceiver : GlanceAppWidgetReceiver() {
    override val glanceAppWidget: GlanceAppWidget = DueTasksWidget()

    override fun onEnabled(context: Context) {
        super.onEnabled(context)
        RecurringCheckWorker.scheduleFromStored(context)
        if (RecurringCheckWorker.hasSessionCookie(context)) {
            RecurringCheckWorker.enqueueImmediateRefresh(context)
        }
    }

    override fun onUpdate(
        context: Context,
        appWidgetManager: AppWidgetManager,
        appWidgetIds: IntArray
    ) {
        super.onUpdate(context, appWidgetManager, appWidgetIds)
        RecurringCheckWorker.scheduleFromStored(context)
        val snapshot = WidgetSnapshotStore.read(context)
        val hasSession = RecurringCheckWorker.hasSessionCookie(context)
        val hasPendingOps = WidgetSnapshotStore.readPendingOps(context).isNotEmpty()
        if (
            RecurringCheckWorker.shouldRefreshOnWidgetUpdate(
                snapshot = snapshot,
                nowMs = System.currentTimeMillis(),
                hasSessionCookie = hasSession,
                hasPendingOps = hasPendingOps
            )
        ) {
            RecurringCheckWorker.enqueueImmediateRefresh(context)
        }
    }
}

class DueTasksWidget : GlanceAppWidget() {
    override suspend fun provideGlance(context: Context, id: GlanceId) {
        val nowMs = System.currentTimeMillis()
        val pendingOps = WidgetSnapshotStore.readPendingOps(context)
        val rawSnapshot = WidgetSnapshotStore.read(context)
        val snapshot = rawSnapshot?.let { WidgetSnapshotStore.applyPendingOverlays(it, pendingOps, nowMs) }
        val hasSession = RecurringCheckWorker.hasSessionCookie(context)
        if (snapshot == null && hasSession) {
            RecurringCheckWorker.enqueueImmediateRefresh(context)
        }
        provideContent {
            GlanceTheme {
                DueTasksWidgetContent(
                    context = context,
                    snapshot = snapshot,
                    hasSession = hasSession,
                    pendingOpsCount = pendingOps.size,
                    nowMs = nowMs
                )
            }
        }
    }
}

@Composable
private fun DueTasksWidgetContent(
    context: Context,
    snapshot: WidgetSnapshot?,
    hasSession: Boolean,
    pendingOpsCount: Int,
    nowMs: Long
) {
    val openHome = openRouteIntent(context, "/#/")
    val openNotifications = openRouteIntent(context, "/#/notifications")
    val sortedTasks = snapshot?.let { WidgetSnapshotStore.sortTasksForWidget(it.dueTasks, nowMs) }.orEmpty()
    val overdueCount = sortedTasks.count { WidgetSnapshotStore.isTaskOverdue(it, nowMs) }
    val dueNowCount = sortedTasks.count { WidgetSnapshotStore.isTaskDueNow(it, nowMs) }
    val dueOnlyCount = (dueNowCount - overdueCount).coerceAtLeast(0)
    val activeBanner = snapshot
        ?.statusMessage
        ?.takeIf {
            it.isNotBlank() &&
                snapshot.statusMessageAtMs > 0L &&
                nowMs - snapshot.statusMessageAtMs <= WidgetSnapshotStore.STATUS_BANNER_TTL_MS
        }
        .orEmpty()

    Column(
        modifier = GlanceModifier
            .fillMaxSize()
            .background(GlanceTheme.colors.surface)
            .cornerRadius(22.dp)
            .padding(horizontal = 12.dp, vertical = 10.dp)
    ) {
        Row(
            modifier = GlanceModifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically
        ) {
            Row(
                modifier = GlanceModifier
                    .defaultWeight()
                    .clickable(actionStartActivity(openHome)),
                verticalAlignment = Alignment.CenterVertically
            ) {
                Text(
                    text = "Tasks",
                    style = TextStyle(
                        color = GlanceTheme.colors.onSurface,
                        fontSize = 15.sp,
                        fontWeight = FontWeight.Bold
                    )
                )
                if (overdueCount > 0) {
                    Spacer(modifier = GlanceModifier.width(6.dp))
                    Box(
                        modifier = GlanceModifier
                            .background(WidgetPalette.overdueBadgeBg)
                            .cornerRadius(8.dp)
                            .padding(horizontal = 6.dp, vertical = 2.dp),
                        contentAlignment = Alignment.Center
                    ) {
                        Text(
                            text = if (dueOnlyCount > 0) "$overdueCount late · $dueOnlyCount due" else "$overdueCount overdue",
                            maxLines = 1,
                            style = TextStyle(
                                color = WidgetPalette.overdueFg,
                                fontSize = 10.sp,
                                fontWeight = FontWeight.Bold
                            )
                        )
                    }
                } else if (dueOnlyCount > 0) {
                    Spacer(modifier = GlanceModifier.width(6.dp))
                    Box(
                        modifier = GlanceModifier
                            .background(WidgetPalette.dueBadgeBg)
                            .cornerRadius(8.dp)
                            .padding(horizontal = 6.dp, vertical = 2.dp),
                        contentAlignment = Alignment.Center
                    ) {
                        Text(
                            text = "$dueOnlyCount due",
                            maxLines = 1,
                            style = TextStyle(
                                color = WidgetPalette.dueFg,
                                fontSize = 10.sp,
                                fontWeight = FontWeight.Bold
                            )
                        )
                    }
                }
            }
            if (pendingOpsCount > 0) {
                Box(
                    modifier = GlanceModifier
                        .background(WidgetPalette.pendingBadgeBg)
                        .cornerRadius(8.dp)
                        .clickable(actionRunCallback<WidgetRefreshAction>())
                        .padding(horizontal = 6.dp, vertical = 2.dp),
                    contentAlignment = Alignment.Center
                ) {
                    Text(
                        text = "$pendingOpsCount offline",
                        maxLines = 1,
                        style = TextStyle(
                            color = WidgetPalette.pendingFg,
                            fontSize = 10.sp,
                            fontWeight = FontWeight.Bold
                        )
                    )
                }
                Spacer(modifier = GlanceModifier.width(4.dp))
            }
            if (snapshot != null && snapshot.unreadCount > 0) {
                Box(
                    modifier = GlanceModifier
                        .background(GlanceTheme.colors.primaryContainer)
                        .cornerRadius(8.dp)
                        .clickable(actionStartActivity(openNotifications))
                        .padding(horizontal = 6.dp, vertical = 2.dp),
                    contentAlignment = Alignment.Center
                ) {
                    Text(
                        text = "${snapshot.unreadCount}",
                        maxLines = 1,
                        style = TextStyle(
                            color = GlanceTheme.colors.onPrimaryContainer,
                            fontSize = 10.sp,
                            fontWeight = FontWeight.Bold
                        )
                    )
                }
                Spacer(modifier = GlanceModifier.width(4.dp))
            }
            Box(
                modifier = GlanceModifier
                    .size(32.dp)
                    .cornerRadius(16.dp)
                    .clickable(actionRunCallback<WidgetRefreshAction>()),
                contentAlignment = Alignment.Center
            ) {
                Image(
                    provider = ImageProvider(R.drawable.widget_ic_refresh),
                    contentDescription = "Refresh tasks",
                    modifier = GlanceModifier.size(18.dp),
                    colorFilter = ColorFilter.tint(GlanceTheme.colors.onSurfaceVariant)
                )
            }
        }

        if (activeBanner.isNotEmpty()) {
            Spacer(modifier = GlanceModifier.height(4.dp))
            val isOfflineBanner = activeBanner.contains("offline", ignoreCase = true)
            Box(
                modifier = GlanceModifier
                    .fillMaxWidth()
                    .background(if (isOfflineBanner) WidgetPalette.pendingBadgeBg else WidgetPalette.doneBadgeBg)
                    .cornerRadius(8.dp)
                    .padding(horizontal = 8.dp, vertical = 4.dp)
            ) {
                Text(
                    text = activeBanner,
                    maxLines = 1,
                    style = TextStyle(
                        color = if (isOfflineBanner) WidgetPalette.pendingFg else WidgetPalette.doneFg,
                        fontSize = 11.sp,
                        fontWeight = FontWeight.Medium
                    )
                )
            }
        }
        Spacer(modifier = GlanceModifier.height(6.dp))

        if (snapshot == null) {
            Column(
                modifier = GlanceModifier
                    .fillMaxSize()
                    .clickable(
                        if (hasSession) {
                            actionRunCallback<WidgetRefreshAction>()
                        } else {
                            actionStartActivity(openHome)
                        }
                    ),
                verticalAlignment = Alignment.CenterVertically,
                horizontalAlignment = Alignment.CenterHorizontally
            ) {
                Text(
                    text = if (hasSession) "Syncing tasks…" else "Sign in to planrs",
                    style = TextStyle(
                        color = GlanceTheme.colors.onSurfaceVariant,
                        fontSize = 13.sp
                    )
                )
            }
        } else if (sortedTasks.isEmpty() && snapshot.recentNotifications.isEmpty()) {
            Column(
                modifier = GlanceModifier
                    .fillMaxSize()
                    .clickable(actionStartActivity(openHome)),
                verticalAlignment = Alignment.CenterVertically,
                horizontalAlignment = Alignment.CenterHorizontally
            ) {
                Text(
                    text = "All caught up",
                    style = TextStyle(
                        color = GlanceTheme.colors.onSurfaceVariant,
                        fontSize = 13.sp,
                        fontWeight = FontWeight.Medium
                    )
                )
            }
        } else {
            LazyColumn(modifier = GlanceModifier.fillMaxSize()) {
                itemsIndexed(
                    items = sortedTasks,
                    itemId = { _, item ->
                        val state = classifyTaskVisualState(item, nowMs)
                        val busy = item.isCompleting &&
                            (item.completingAtMs <= 0L || nowMs - item.completingAtMs < WidgetSnapshotStore.STALE_COMPLETING_MS)
                        "${item.docId}:${item.taskId}:${item.occurrenceKey}:${item.dueAtMs}:$state:$busy:${item.completedCount}:${item.scheduleSummary}:${item.nextAssigneeName}:${item.assigneePoolCount}".hashCode().toLong()
                    }
                ) { index, task ->
                    val state = classifyTaskVisualState(task, nowMs)
                    val isChecked = WidgetSnapshotStore.isTaskChecked(task, nowMs)
                    val isBusy = task.isCompleting &&
                        (task.completingAtMs <= 0L || nowMs - task.completingAtMs < WidgetSnapshotStore.STALE_COMPLETING_MS)
                    val cardBg = when (state) {
                        WidgetTaskVisualState.OVERDUE -> WidgetPalette.overdueCardBg
                        WidgetTaskVisualState.DUE_NOW, WidgetTaskVisualState.PENDING_UNDO -> WidgetPalette.dueCardBg
                        WidgetTaskVisualState.DONE, WidgetTaskVisualState.PENDING_COMPLETE -> WidgetPalette.doneCardBg
                        WidgetTaskVisualState.UPCOMING -> WidgetPalette.upcomingCardBg
                    }
                    val badgeBg = when (state) {
                        WidgetTaskVisualState.OVERDUE -> WidgetPalette.overdueBadgeBg
                        WidgetTaskVisualState.DUE_NOW -> WidgetPalette.dueBadgeBg
                        WidgetTaskVisualState.DONE -> WidgetPalette.doneBadgeBg
                        WidgetTaskVisualState.PENDING_COMPLETE, WidgetTaskVisualState.PENDING_UNDO -> WidgetPalette.pendingBadgeBg
                        WidgetTaskVisualState.UPCOMING -> WidgetPalette.upcomingBadgeBg
                    }
                    val badgeFg = when (state) {
                        WidgetTaskVisualState.OVERDUE -> WidgetPalette.overdueFg
                        WidgetTaskVisualState.DUE_NOW -> WidgetPalette.dueFg
                        WidgetTaskVisualState.DONE -> WidgetPalette.doneFg
                        WidgetTaskVisualState.PENDING_COMPLETE, WidgetTaskVisualState.PENDING_UNDO -> WidgetPalette.pendingFg
                        WidgetTaskVisualState.UPCOMING -> WidgetPalette.upcomingFg
                    }
                    val toggleIcon = if (isChecked) {
                        R.drawable.widget_checkbox_checked
                    } else {
                        R.drawable.widget_checkbox_unchecked
                    }
                    val toggleTint = when (state) {
                        WidgetTaskVisualState.OVERDUE -> WidgetPalette.overdueFg
                        WidgetTaskVisualState.DUE_NOW -> WidgetPalette.dueFg
                        WidgetTaskVisualState.DONE -> WidgetPalette.doneFg
                        WidgetTaskVisualState.PENDING_COMPLETE -> WidgetPalette.pendingFg
                        WidgetTaskVisualState.PENDING_UNDO -> WidgetPalette.pendingFg
                        WidgetTaskVisualState.UPCOMING -> WidgetPalette.checkboxOutline
                    }
                    val canToggle = task.docId.isNotBlank() && task.taskId.isNotBlank() && !isBusy
                    val clickAction = if (isChecked) {
                        WidgetCompleteTaskAction.ACTION_UNDO
                    } else {
                        WidgetCompleteTaskAction.ACTION_COMPLETE
                    }
                    val toggleDescription = if (isChecked) {
                        "Undo ${task.title}"
                    } else {
                        "Complete ${task.title}"
                    }
                    val badgeText = formatTaskStatusBadge(task, state, isBusy, nowMs)
                    val scheduleLine = formatTaskScheduleLine(task, state, isBusy, nowMs)
                    val metaLine = formatTaskMetaLine(task, state)

                    Column(modifier = GlanceModifier.fillMaxWidth()) {
                        Row(
                            modifier = GlanceModifier
                                .fillMaxWidth()
                                .background(cardBg)
                                .cornerRadius(12.dp)
                                .padding(start = 4.dp, end = 10.dp, top = 6.dp, bottom = 6.dp),
                            verticalAlignment = Alignment.Top
                        ) {
                            Box(
                                modifier = GlanceModifier
                                    .size(38.dp)
                                    .cornerRadius(8.dp)
                                    .then(
                                        if (canToggle) {
                                            GlanceModifier.clickable(
                                                actionRunCallback<WidgetCompleteTaskAction>(
                                                    actionParametersOf(
                                                        WidgetCompleteTaskAction.KEY_DOC_ID to task.docId,
                                                        WidgetCompleteTaskAction.KEY_TASK_ID to task.taskId,
                                                        WidgetCompleteTaskAction.KEY_OCCURRENCE_KEY to task.occurrenceKey,
                                                        WidgetCompleteTaskAction.KEY_DEDUP_KEY to task.dedupKey,
                                                        WidgetCompleteTaskAction.KEY_COMPLETION_ID to task.lastCompletionId,
                                                        WidgetCompleteTaskAction.KEY_COMPLETED_COUNT to task.completedCount,
                                                        WidgetCompleteTaskAction.KEY_ACTION to clickAction
                                                    )
                                                )
                                            )
                                        } else {
                                            GlanceModifier
                                        }
                                    ),
                                contentAlignment = Alignment.Center
                            ) {
                                Image(
                                    provider = ImageProvider(toggleIcon),
                                    contentDescription = toggleDescription,
                                    modifier = GlanceModifier.size(21.dp),
                                    colorFilter = ColorFilter.tint(toggleTint)
                                )
                            }
                            Spacer(modifier = GlanceModifier.width(4.dp))
                            Column(
                                modifier = GlanceModifier
                                    .defaultWeight()
                                    .padding(vertical = 2.dp)
                                    .clickable(actionStartActivity(openRouteIntent(context, task.url)))
                            ) {
                                Row(
                                    modifier = GlanceModifier.fillMaxWidth(),
                                    verticalAlignment = Alignment.CenterVertically
                                ) {
                                    Text(
                                        text = task.title,
                                        maxLines = 1,
                                        modifier = GlanceModifier.defaultWeight(),
                                        style = TextStyle(
                                            color = if (isChecked) {
                                                GlanceTheme.colors.onSurfaceVariant
                                            } else {
                                                GlanceTheme.colors.onSurface
                                            },
                                            fontSize = 13.sp,
                                            fontWeight = if (isChecked) FontWeight.Normal else FontWeight.Bold,
                                            textDecoration = if (isChecked) {
                                                TextDecoration.LineThrough
                                            } else {
                                                TextDecoration.None
                                            }
                                        )
                                    )
                                    if (badgeText.isNotEmpty()) {
                                        Spacer(modifier = GlanceModifier.width(6.dp))
                                        Box(
                                            modifier = GlanceModifier
                                                .background(badgeBg)
                                                .cornerRadius(6.dp)
                                                .padding(horizontal = 6.dp, vertical = 2.dp),
                                            contentAlignment = Alignment.Center
                                        ) {
                                            Text(
                                                text = badgeText,
                                                maxLines = 1,
                                                style = TextStyle(
                                                    color = badgeFg,
                                                    fontSize = 10.sp,
                                                    fontWeight = FontWeight.Bold
                                                )
                                            )
                                        }
                                    }
                                }
                                if (scheduleLine.isNotEmpty()) {
                                    Spacer(modifier = GlanceModifier.height(2.dp))
                                    Text(
                                        text = scheduleLine,
                                        maxLines = 1,
                                        style = TextStyle(
                                            color = when (state) {
                                                WidgetTaskVisualState.OVERDUE -> WidgetPalette.overdueFg
                                                WidgetTaskVisualState.DUE_NOW -> WidgetPalette.dueFg
                                                WidgetTaskVisualState.PENDING_COMPLETE,
                                                WidgetTaskVisualState.PENDING_UNDO -> WidgetPalette.pendingFg
                                                WidgetTaskVisualState.DONE -> WidgetPalette.doneFg
                                                WidgetTaskVisualState.UPCOMING -> GlanceTheme.colors.onSurfaceVariant
                                            },
                                            fontSize = 11.sp,
                                            fontWeight = if (state == WidgetTaskVisualState.OVERDUE || state == WidgetTaskVisualState.DUE_NOW) {
                                                FontWeight.Medium
                                            } else {
                                                FontWeight.Normal
                                            }
                                        )
                                    )
                                }
                                if (metaLine.isNotEmpty()) {
                                    Spacer(modifier = GlanceModifier.height(1.dp))
                                    Text(
                                        text = metaLine,
                                        maxLines = 1,
                                        style = TextStyle(
                                            color = GlanceTheme.colors.onSurfaceVariant,
                                            fontSize = 10.sp,
                                            fontWeight = FontWeight.Normal
                                        )
                                    )
                                }
                            }
                        }
                        if (index < sortedTasks.lastIndex) {
                            Spacer(modifier = GlanceModifier.height(6.dp))
                        }
                    }
                }
                if (sortedTasks.isEmpty()) {
                    itemsIndexed(
                        items = snapshot.recentNotifications,
                        itemId = { _, item -> item.id.hashCode().toLong() }
                    ) { index, notif ->
                        Column(modifier = GlanceModifier.fillMaxWidth()) {
                            Column(
                                modifier = GlanceModifier
                                    .fillMaxWidth()
                                    .background(WidgetPalette.upcomingCardBg)
                                    .cornerRadius(10.dp)
                                    .padding(horizontal = 10.dp, vertical = 7.dp)
                                    .clickable(actionStartActivity(openRouteIntent(context, notif.url)))
                            ) {
                                Text(
                                    text = notif.title,
                                    maxLines = 1,
                                    style = TextStyle(
                                        color = GlanceTheme.colors.onSurface,
                                        fontSize = 13.sp,
                                        fontWeight = FontWeight.Medium
                                    )
                                )
                                if (notif.body.isNotBlank()) {
                                    Text(
                                        text = notif.body,
                                        maxLines = 1,
                                        style = TextStyle(
                                            color = GlanceTheme.colors.onSurfaceVariant,
                                            fontSize = 11.sp
                                        )
                                    )
                                }
                            }
                            if (index < snapshot.recentNotifications.lastIndex) {
                                Spacer(modifier = GlanceModifier.height(5.dp))
                            }
                        }
                    }
                }
            }
        }
    }
}

internal fun classifyTaskVisualState(
    task: WidgetDueTask,
    nowMs: Long
): WidgetTaskVisualState {
    return when (task.pendingAction) {
        PendingTaskOpKind.COMPLETE -> WidgetTaskVisualState.PENDING_COMPLETE
        PendingTaskOpKind.UNDO -> WidgetTaskVisualState.PENDING_UNDO
        null -> when {
            WidgetSnapshotStore.isTaskChecked(task, nowMs) -> WidgetTaskVisualState.DONE
            WidgetSnapshotStore.isTaskOverdue(task, nowMs) -> WidgetTaskVisualState.OVERDUE
            WidgetSnapshotStore.isTaskDueNow(task, nowMs) -> WidgetTaskVisualState.DUE_NOW
            else -> WidgetTaskVisualState.UPCOMING
        }
    }
}

internal fun formatTaskStatusBadge(
    task: WidgetDueTask,
    state: WidgetTaskVisualState,
    isBusy: Boolean,
    nowMs: Long
): String {
    if (isBusy) return "…"
    return when (state) {
        WidgetTaskVisualState.OVERDUE -> "Overdue"
        WidgetTaskVisualState.DUE_NOW -> "Due now"
        WidgetTaskVisualState.DONE -> "Done"
        WidgetTaskVisualState.PENDING_COMPLETE -> "Offline"
        WidgetTaskVisualState.PENDING_UNDO -> "Offline"
        WidgetTaskVisualState.UPCOMING -> formatCompactRelativeAhead(task.dueAtMs, nowMs)
    }
}

internal fun formatTaskScheduleLine(
    task: WidgetDueTask,
    state: WidgetTaskVisualState,
    isBusy: Boolean,
    nowMs: Long
): String {
    if (isBusy) {
        return if (WidgetSnapshotStore.isTaskChecked(task, nowMs)) "Completing…" else "Undoing…"
    }
    val cadence = task.scheduleSummary.trim()
    val dueDateLabel = formatShortDateTime(task.dueAtMs, nowMs)
    return when (state) {
        WidgetTaskVisualState.PENDING_COMPLETE -> {
            val parts = mutableListOf<String>()
            if (task.rotatesToOther) {
                val nextWho = task.nextAssigneeName.ifBlank { "other" }
                parts.add("Next: $nextWho")
            } else if (dueDateLabel.isNotEmpty()) {
                parts.add("Next $dueDateLabel")
            } else {
                parts.add("Pending sync")
            }
            parts.add("Tap to undo")
            parts.joinToString(" · ")
        }
        WidgetTaskVisualState.PENDING_UNDO -> "Undo pending sync · Tap to restore"
        WidgetTaskVisualState.DONE -> {
            val parts = mutableListOf<String>()
            if (dueDateLabel.isNotEmpty()) parts.add("Next $dueDateLabel")
            if (cadence.isNotEmpty()) parts.add(cadence)
            if (parts.isEmpty()) "Tap to undo" else parts.joinToString(" · ")
        }
        WidgetTaskVisualState.OVERDUE -> {
            val parts = mutableListOf<String>()
            val ago = formatRelativeAgo(task.dueAtMs, nowMs)
            if (ago.isNotEmpty()) parts.add(ago)
            if (dueDateLabel.isNotEmpty()) parts.add(dueDateLabel)
            if (cadence.isNotEmpty()) parts.add(cadence)
            parts.joinToString(" · ")
        }
        WidgetTaskVisualState.DUE_NOW -> {
            val parts = mutableListOf<String>()
            if (dueDateLabel.isNotEmpty()) {
                parts.add(dueDateLabel)
            } else if (task.scheduleMode == "after_completion") {
                parts.add("After completion")
            }
            if (cadence.isNotEmpty()) parts.add(cadence)
            parts.joinToString(" · ")
        }
        WidgetTaskVisualState.UPCOMING -> {
            val parts = mutableListOf<String>()
            if (dueDateLabel.isNotEmpty()) parts.add(dueDateLabel)
            if (cadence.isNotEmpty()) parts.add(cadence)
            parts.joinToString(" · ")
        }
    }
}

internal fun formatPoolPreview(pool: List<String>, totalCount: Int): String {
    if (pool.isEmpty()) return ""
    val shown = pool.take(3)
    val effectiveTotal = maxOf(totalCount, pool.size)
    val overflow = effectiveTotal - shown.size
    return if (overflow > 0) {
        "${shown.joinToString(", ")} +$overflow"
    } else {
        shown.joinToString(", ")
    }
}

internal fun formatTaskMetaLine(
    task: WidgetDueTask,
    state: WidgetTaskVisualState
): String {
    val parts = mutableListOf<String>()
    if (state == WidgetTaskVisualState.DONE) {
        parts.add("Tap to undo")
    }
    when (task.rotationMode) {
        "unassigned" -> parts.add("Anyone")
        "random" -> {
            val poolText = formatPoolPreview(task.assigneePool, task.assigneePoolCount)
            if (poolText.isNotEmpty()) {
                parts.add("Random · $poolText")
            } else if (task.nextAssigneeName.isNotEmpty()) {
                parts.add("Random · Next: ${task.nextAssigneeName}")
            } else {
                parts.add("Random")
            }
        }
        "rotate" -> {
            val poolSize = maxOf(task.assigneePoolCount, task.assigneePool.size)
            if (poolSize <= 1) {
                if (task.assigneeName.isNotEmpty()) {
                    parts.add("${task.assigneeName} · Fixed")
                } else {
                    parts.add("Fixed")
                }
            } else {
                if (state != WidgetTaskVisualState.PENDING_COMPLETE && task.nextAssigneeName.isNotEmpty()) {
                    parts.add("Next: ${task.nextAssigneeName}")
                }
                val poolText = formatPoolPreview(task.assigneePool, poolSize)
                if (poolText.isNotEmpty()) {
                    parts.add("Pool: $poolText")
                }
            }
        }
        else -> {
            if (task.nextAssigneeName.isNotEmpty() && state != WidgetTaskVisualState.PENDING_COMPLETE) {
                parts.add("Next: ${task.nextAssigneeName}")
            } else if (task.assigneeName.isNotEmpty()) {
                parts.add(task.assigneeName)
            }
        }
    }
    if (task.scheduleMode == "after_completion" && state != WidgetTaskVisualState.DUE_NOW) {
        parts.add("After done")
    }
    if (task.documentTitle.isNotBlank()) {
        parts.add(task.documentTitle.trim())
    }
    return parts.joinToString(" · ")
}

internal fun formatCompactRelativeAhead(dueAtMs: Long, nowMs: Long): String {
    if (dueAtMs <= 0L) return "Upcoming"
    val diffMs = dueAtMs - nowMs
    if (diffMs <= 60_000L) return "Soon"
    val totalMinutes = (diffMs / 60_000.0).roundToLong().coerceAtLeast(1L)
    val days = totalMinutes / 1_440L
    val hours = (totalMinutes % 1_440L) / 60L
    val minutes = totalMinutes % 60L
    return when {
        days >= 7L -> "In ${days / 7L}w"
        days > 0L -> "In ${days}d"
        hours > 0L -> "In ${hours}h"
        else -> "In ${minutes.coerceAtLeast(1L)}m"
    }
}

internal fun formatRelativeAgo(dueAtMs: Long, nowMs: Long): String {
    if (dueAtMs <= 0L || dueAtMs > nowMs) return ""
    val diffMs = nowMs - dueAtMs
    if (diffMs < 60_000L) return "Due now"
    val totalMinutes = (diffMs / 60_000.0).roundToLong().coerceAtLeast(1L)
    val days = totalMinutes / 1_440L
    val hours = (totalMinutes % 1_440L) / 60L
    val minutes = totalMinutes % 60L
    return when {
        days > 0L && hours > 0L -> "${days}d ${hours}h ago"
        days > 0L -> "${days}d ago"
        hours > 0L && minutes > 0L -> "${hours}h ${minutes}m ago"
        hours > 0L -> "${hours}h ago"
        else -> "${minutes.coerceAtLeast(1L)}m ago"
    }
}

private fun openRouteIntent(context: Context, route: String): Intent {
    return Intent(context, MainActivity::class.java).apply {
        action = MainActivity.ACTION_OPEN_ROUTE
        data = Uri.parse("planrs://open?route=${Uri.encode(route)}")
        flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_NEW_TASK
        putExtra(MainActivity.EXTRA_ROUTE, route)
    }
}

internal fun formatShortDateTime(dueAtMs: Long, nowMs: Long): String {
    if (dueAtMs <= 0L) return ""
    val locale = Locale.getDefault()
    val timeText = SimpleDateFormat("HH:mm", locale).format(Date(dueAtMs))
    val target = Calendar.getInstance().apply { timeInMillis = dueAtMs }
    val today = Calendar.getInstance().apply { timeInMillis = nowMs }
    val yesterday = (today.clone() as Calendar).apply { add(Calendar.DAY_OF_YEAR, -1) }
    val tomorrow = (today.clone() as Calendar).apply { add(Calendar.DAY_OF_YEAR, 1) }

    return when {
        sameDay(target, today) -> "Today, $timeText"
        sameDay(target, tomorrow) -> "Tomorrow, $timeText"
        sameDay(target, yesterday) -> "Yesterday, $timeText"
        target.get(Calendar.YEAR) == today.get(Calendar.YEAR) ->
            SimpleDateFormat("MMM d, HH:mm", locale).format(Date(dueAtMs))
        else ->
            SimpleDateFormat("MMM d yyyy, HH:mm", locale).format(Date(dueAtMs))
    }
}

internal fun formatReminderDueLabel(dueAtMs: Long, nowMs: Long): String {
    val dayText = formatShortDateTime(dueAtMs, nowMs)
    if (dayText.isEmpty()) return ""
    return if (dueAtMs <= nowMs) "Overdue · $dayText" else dayText
}

private fun sameDay(a: Calendar, b: Calendar): Boolean {
    return a.get(Calendar.YEAR) == b.get(Calendar.YEAR) &&
        a.get(Calendar.DAY_OF_YEAR) == b.get(Calendar.DAY_OF_YEAR)
}
