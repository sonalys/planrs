package app.planrs.android.widget

import android.appwidget.AppWidgetManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.compose.runtime.Composable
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
    val dueNowCount = sortedTasks.count { WidgetSnapshotStore.isTaskDueNow(it, nowMs) }
    val overdueCount = sortedTasks.count {
        !WidgetSnapshotStore.isTaskChecked(it, nowMs) && it.dueAtMs in 1..nowMs
    }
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
            .padding(horizontal = 14.dp, vertical = 12.dp)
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
                        fontSize = 16.sp,
                        fontWeight = FontWeight.Bold
                    )
                )
                if (dueNowCount > 0) {
                    Spacer(modifier = GlanceModifier.width(6.dp))
                    Text(
                        text = dueNowCount.toString(),
                        style = TextStyle(
                            color = if (overdueCount > 0) {
                                GlanceTheme.colors.error
                            } else {
                                GlanceTheme.colors.primary
                            },
                            fontSize = 14.sp,
                            fontWeight = FontWeight.Bold
                        )
                    )
                }
            }
            if (pendingOpsCount > 0) {
                Box(
                    modifier = GlanceModifier
                        .background(GlanceTheme.colors.secondaryContainer)
                        .cornerRadius(10.dp)
                        .clickable(actionRunCallback<WidgetRefreshAction>())
                        .padding(horizontal = 7.dp, vertical = 2.dp),
                    contentAlignment = Alignment.Center
                ) {
                    Text(
                        text = "$pendingOpsCount offline",
                        style = TextStyle(
                            color = GlanceTheme.colors.onSecondaryContainer,
                            fontSize = 10.sp,
                            fontWeight = FontWeight.Medium
                        )
                    )
                }
                Spacer(modifier = GlanceModifier.width(4.dp))
            }
            if (snapshot != null && snapshot.unreadCount > 0) {
                Box(
                    modifier = GlanceModifier
                        .background(GlanceTheme.colors.primaryContainer)
                        .cornerRadius(10.dp)
                        .clickable(actionStartActivity(openNotifications))
                        .padding(horizontal = 7.dp, vertical = 2.dp),
                    contentAlignment = Alignment.Center
                ) {
                    Text(
                        text = "${snapshot.unreadCount}",
                        style = TextStyle(
                            color = GlanceTheme.colors.onPrimaryContainer,
                            fontSize = 11.sp,
                            fontWeight = FontWeight.Bold
                        )
                    )
                }
                Spacer(modifier = GlanceModifier.width(4.dp))
            }
            Box(
                modifier = GlanceModifier
                    .size(34.dp)
                    .cornerRadius(17.dp)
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

        Spacer(modifier = GlanceModifier.height(6.dp))
        Box(
            modifier = GlanceModifier
                .fillMaxWidth()
                .height(1.dp)
                .background(GlanceTheme.colors.surfaceVariant)
        ) {}

        if (activeBanner.isNotEmpty()) {
            Spacer(modifier = GlanceModifier.height(4.dp))
            Text(
                text = activeBanner,
                maxLines = 1,
                style = TextStyle(
                    color = GlanceTheme.colors.primary,
                    fontSize = 11.sp,
                    fontWeight = FontWeight.Medium
                )
            )
        }
        Spacer(modifier = GlanceModifier.height(4.dp))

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
                        val checked = WidgetSnapshotStore.isTaskChecked(item, nowMs)
                        "${item.docId}:${item.taskId}:${item.occurrenceKey}:$checked:${item.completedCount}:${item.pendingAction}".hashCode().toLong()
                    }
                ) { index, task ->
                    val isChecked = WidgetSnapshotStore.isTaskChecked(task, nowMs)
                    val isDueNow = WidgetSnapshotStore.isTaskDueNow(task, nowMs)
                    val isOverdue = !isChecked && task.dueAtMs in 1..nowMs
                    val isToday = !isChecked && !isOverdue && isSameCalendarDay(task.dueAtMs, nowMs)
                    val isBusy = task.isCompleting &&
                        (task.completingAtMs <= 0L || nowMs - task.completingAtMs < WidgetSnapshotStore.STALE_COMPLETING_MS)
                    val toggleIcon = if (isChecked) {
                        R.drawable.widget_checkbox_checked
                    } else {
                        R.drawable.widget_checkbox_unchecked
                    }
                    val toggleTint = when {
                        isChecked -> GlanceTheme.colors.primary
                        isOverdue -> GlanceTheme.colors.error
                        isDueNow || isToday -> GlanceTheme.colors.primary
                        else -> GlanceTheme.colors.outline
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
                    Column(modifier = GlanceModifier.fillMaxWidth()) {
                        Row(
                            modifier = GlanceModifier
                                .fillMaxWidth()
                                .padding(vertical = 4.dp),
                            verticalAlignment = Alignment.CenterVertically
                        ) {
                            Box(
                                modifier = GlanceModifier
                                    .size(44.dp)
                                    .cornerRadius(22.dp)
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
                                    modifier = GlanceModifier.size(22.dp),
                                    colorFilter = ColorFilter.tint(toggleTint)
                                )
                            }
                            Spacer(modifier = GlanceModifier.width(4.dp))
                            Column(
                                modifier = GlanceModifier
                                    .defaultWeight()
                                    .padding(vertical = 4.dp)
                                    .clickable(actionStartActivity(openRouteIntent(context, task.url)))
                            ) {
                                Text(
                                    text = task.title,
                                    maxLines = 1,
                                    style = TextStyle(
                                        color = if (isChecked) {
                                            GlanceTheme.colors.onSurfaceVariant
                                        } else {
                                            GlanceTheme.colors.onSurface
                                        },
                                        fontSize = 14.sp,
                                        fontWeight = if (isChecked) FontWeight.Normal else FontWeight.Medium,
                                        textDecoration = if (isChecked) {
                                            TextDecoration.LineThrough
                                        } else {
                                            TextDecoration.None
                                        }
                                    )
                                )
                                val subtitle = formatTaskSubtitle(task, isChecked, isBusy, nowMs)
                                if (subtitle.isNotEmpty()) {
                                    Text(
                                        text = subtitle,
                                        maxLines = 1,
                                        style = TextStyle(
                                            color = when {
                                                isChecked -> GlanceTheme.colors.onSurfaceVariant
                                                isOverdue -> GlanceTheme.colors.error
                                                isDueNow || isToday -> GlanceTheme.colors.primary
                                                else -> GlanceTheme.colors.onSurfaceVariant
                                            },
                                            fontSize = 11.sp,
                                            fontWeight = if (isOverdue) FontWeight.Medium else FontWeight.Normal
                                        )
                                    )
                                }
                            }
                        }
                        if (index < sortedTasks.lastIndex) {
                            Box(
                                modifier = GlanceModifier
                                    .fillMaxWidth()
                                    .padding(start = 48.dp)
                                    .height(1.dp)
                                    .background(GlanceTheme.colors.surfaceVariant)
                            ) {}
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
                                    .padding(vertical = 6.dp)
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
                                Box(
                                    modifier = GlanceModifier
                                        .fillMaxWidth()
                                        .height(1.dp)
                                        .background(GlanceTheme.colors.surfaceVariant)
                                ) {}
                            }
                        }
                    }
                }
            }
        }
    }
}

private fun formatTaskSubtitle(
    task: WidgetDueTask,
    isChecked: Boolean,
    isBusy: Boolean,
    nowMs: Long
): String {
    val pageSuffix = if (task.documentTitle.isNotBlank()) " · ${task.documentTitle}" else ""
    if (isBusy) {
        return if (isChecked) "Completing…$pageSuffix" else "Undoing…$pageSuffix"
    }
    if (task.pendingAction == PendingTaskOpKind.COMPLETE) {
        return "Done · Pending sync$pageSuffix"
    }
    if (task.pendingAction == PendingTaskOpKind.UNDO) {
        return "Undone · Pending sync$pageSuffix"
    }
    if (isChecked) {
        val nextLabel = formatReminderDueLabel(task.dueAtMs, nowMs)
        return if (nextLabel.isNotEmpty()) {
            "Done · Next $nextLabel$pageSuffix"
        } else {
            "Done$pageSuffix"
        }
    }
    val dueLabel = formatReminderDueLabel(task.dueAtMs, nowMs)
    return if (dueLabel.isNotEmpty()) {
        "$dueLabel$pageSuffix"
    } else if (task.documentTitle.isNotBlank()) {
        task.documentTitle
    } else {
        ""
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

private fun isSameCalendarDay(targetMs: Long, referenceMs: Long): Boolean {
    if (targetMs <= 0L) return false
    val target = Calendar.getInstance().apply { timeInMillis = targetMs }
    val ref = Calendar.getInstance().apply { timeInMillis = referenceMs }
    return target.get(Calendar.YEAR) == ref.get(Calendar.YEAR) &&
        target.get(Calendar.DAY_OF_YEAR) == ref.get(Calendar.DAY_OF_YEAR)
}

internal fun formatReminderDueLabel(dueAtMs: Long, nowMs: Long): String {
    if (dueAtMs <= 0L) return ""
    val locale = Locale.getDefault()
    val timeText = SimpleDateFormat("HH:mm", locale).format(Date(dueAtMs))
    val target = Calendar.getInstance().apply { timeInMillis = dueAtMs }
    val today = Calendar.getInstance().apply { timeInMillis = nowMs }
    val yesterday = (today.clone() as Calendar).apply { add(Calendar.DAY_OF_YEAR, -1) }
    val tomorrow = (today.clone() as Calendar).apply { add(Calendar.DAY_OF_YEAR, 1) }

    val dayText = when {
        sameDay(target, today) -> "Today, $timeText"
        sameDay(target, tomorrow) -> "Tomorrow, $timeText"
        sameDay(target, yesterday) -> "Yesterday, $timeText"
        target.get(Calendar.YEAR) == today.get(Calendar.YEAR) ->
            SimpleDateFormat("MMM d, HH:mm", locale).format(Date(dueAtMs))
        else ->
            SimpleDateFormat("MMM d yyyy, HH:mm", locale).format(Date(dueAtMs))
    }
    return if (dueAtMs <= nowMs) "Overdue · $dayText" else dayText
}

private fun sameDay(a: Calendar, b: Calendar): Boolean {
    return a.get(Calendar.YEAR) == b.get(Calendar.YEAR) &&
        a.get(Calendar.DAY_OF_YEAR) == b.get(Calendar.DAY_OF_YEAR)
}
