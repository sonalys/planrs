package app.planrs.android.widget

import android.appwidget.AppWidgetManager
import android.content.Context
import android.content.Intent
import android.content.res.ColorStateList
import android.net.Uri
import android.os.Build
import android.widget.RemoteViews
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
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
import androidx.glance.appwidget.AndroidRemoteViews
import androidx.glance.appwidget.GlanceAppWidget
import androidx.glance.appwidget.GlanceAppWidgetManager
import androidx.glance.appwidget.GlanceAppWidgetReceiver
import androidx.glance.appwidget.action.actionRunCallback
import androidx.glance.appwidget.action.actionStartActivity
import androidx.glance.appwidget.cornerRadius
import androidx.glance.appwidget.lazy.LazyColumn
import androidx.glance.appwidget.lazy.itemsIndexed
import androidx.glance.appwidget.provideContent
import androidx.glance.background
import androidx.glance.currentState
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

class DueTasksWidgetReceiver : GlanceAppWidgetReceiver() {
    override val glanceAppWidget: GlanceAppWidget = DueTasksWidget()

    override fun onDeleted(context: Context, appWidgetIds: IntArray) {
        super.onDeleted(context, appWidgetIds)
        WidgetThemeStore.deleteConfigs(context, appWidgetIds)
    }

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
        val appWidgetId = try {
            GlanceAppWidgetManager(context).getAppWidgetId(id)
        } catch (_: Exception) {
            AppWidgetManager.INVALID_APPWIDGET_ID
        }
        val initialSnapshot = WidgetSnapshotStore.read(context)
        val initialHasSession = RecurringCheckWorker.hasSessionCookie(context)
        if (initialSnapshot == null && initialHasSession) {
            RecurringCheckWorker.enqueueImmediateRefresh(context)
        }
        provideContent {
            val stateRevision = currentState(WidgetSnapshotStore.KEY_WIDGET_REVISION) ?: 0L
            val liveRevision by WidgetSnapshotStore.revisionFlow.collectAsState()
            val manualSyncing by WidgetSnapshotStore.manualSyncingFlow.collectAsState()
            val renderVersion = maxOf(stateRevision, liveRevision)
            val nowMs = System.currentTimeMillis()
            val pendingOps = WidgetSnapshotStore.readPendingOps(context)
            val rawSnapshot = WidgetSnapshotStore.read(context)
            val snapshot = rawSnapshot?.let {
                WidgetSnapshotStore.applyPendingOverlays(it, pendingOps, nowMs)
            }
            val hasSession = RecurringCheckWorker.hasSessionCookie(context)
            val themeConfig = WidgetThemeStore.readConfig(context, appWidgetId)
            val appTheme = WidgetThemeStore.readAppTheme(context)
            val theme = WidgetThemeStore.resolveTheme(themeConfig, appTheme)
            GlanceTheme {
                DueTasksWidgetContent(
                    context = context,
                    snapshot = snapshot,
                    hasSession = hasSession,
                    manualSyncing = manualSyncing,
                    renderVersion = renderVersion,
                    nowMs = nowMs,
                    theme = theme,
                    cornerRadiusDp = WidgetThemeStore.clampCornerRadiusDp(themeConfig.cornerRadiusDp)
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
    manualSyncing: Boolean,
    renderVersion: Long,
    nowMs: Long,
    theme: ResolvedWidgetTheme,
    cornerRadiusDp: Int
) {
    val openHome = openRouteIntent(context, "/#/")
    val sortedTasks = snapshot?.let { WidgetSnapshotStore.sortTasksForWidget(it.dueTasks, nowMs) }.orEmpty()
    val isSyncing = manualSyncing || (
        snapshot != null &&
            snapshot.isSyncing &&
            snapshot.syncingAtMs > 0L &&
            nowMs - snapshot.syncingAtMs < WidgetSnapshotStore.STALE_SYNCING_MS
        )

    val surfaceBg = if (theme.useMaterialSurface) GlanceTheme.colors.surface else theme.surface.toColorProvider()
    val primaryText = if (theme.useMaterialSurface) GlanceTheme.colors.onSurface else theme.text.toColorProvider()
    val mutedText = if (theme.useMaterialSurface) GlanceTheme.colors.onSurfaceVariant else theme.muted.toColorProvider()
    val rowDivider = theme.divider.toColorProvider()
    val overdueRowBg = theme.overdueRowBg.toColorProvider()
    val overdueBadgeBg = theme.overdueBadgeBg.toColorProvider()
    val overdueFg = theme.overdueFg.toColorProvider()
    val dueRowBg = theme.dueRowBg.toColorProvider()
    val dueBadgeBg = theme.dueBadgeBg.toColorProvider()
    val dueFg = theme.dueFg.toColorProvider()
    val doneRowBg = theme.doneRowBg.toColorProvider()
    val doneBadgeBg = theme.doneBadgeBg.toColorProvider()
    val doneFg = theme.doneFg.toColorProvider()
    val pendingBadgeBg = theme.pendingBadgeBg.toColorProvider()
    val pendingFg = theme.pendingFg.toColorProvider()
    val upcomingRowBg = theme.upcomingRowBg.toColorProvider()
    val upcomingBadgeBg = theme.upcomingBadgeBg.toColorProvider()
    val upcomingFg = theme.upcomingFg.toColorProvider()
    val checkboxOutline = theme.checkboxOutline.toColorProvider()

    Column(
        modifier = GlanceModifier
            .fillMaxSize()
            .background(surfaceBg)
            .then(
                if (cornerRadiusDp > 0) {
                    GlanceModifier.cornerRadius(cornerRadiusDp.dp)
                } else {
                    GlanceModifier
                }
            )
            .padding(top = 10.dp)
    ) {
        Row(
            modifier = GlanceModifier
                .fillMaxWidth()
                .padding(horizontal = 12.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            Text(
                text = "Tasks",
                modifier = GlanceModifier.defaultWeight(),
                style = TextStyle(
                    color = primaryText,
                    fontSize = 15.sp,
                    fontWeight = FontWeight.Bold
                )
            )
            Box(
                modifier = GlanceModifier
                    .size(32.dp)
                    .cornerRadius(16.dp)
                    .then(
                        if (isSyncing) {
                            GlanceModifier
                        } else {
                            GlanceModifier.clickable(actionRunCallback<WidgetRefreshAction>())
                        }
                    ),
                contentAlignment = Alignment.Center
            ) {
                if (isSyncing) {
                    val spinnerViews = RemoteViews(context.packageName, R.layout.widget_refresh_spinner).apply {
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                            val dayTint = if (theme.useMaterialSurface) {
                                context.getColor(android.R.color.system_accent1_600)
                            } else {
                                theme.accent.day
                            }
                            val nightTint = if (theme.useMaterialSurface) {
                                context.getColor(android.R.color.system_accent1_200)
                            } else {
                                theme.accent.night
                            }
                            setColorStateList(
                                R.id.widget_refresh_spinner,
                                "setIndeterminateTintList",
                                ColorStateList.valueOf(dayTint),
                                ColorStateList.valueOf(nightTint)
                            )
                        }
                    }
                    AndroidRemoteViews(
                        remoteViews = spinnerViews,
                        modifier = GlanceModifier.size(18.dp)
                    )
                } else {
                    Image(
                        provider = ImageProvider(R.drawable.widget_ic_refresh),
                        contentDescription = "Refresh tasks",
                        modifier = GlanceModifier.size(18.dp),
                        colorFilter = ColorFilter.tint(mutedText)
                    )
                }
            }
        }

        Spacer(modifier = GlanceModifier.height(6.dp))
        Box(
            modifier = GlanceModifier
                .fillMaxWidth()
                .height(1.dp)
                .background(rowDivider)
        ) {}

        if (snapshot == null) {
            Column(
                modifier = GlanceModifier
                    .fillMaxSize()
                    .padding(horizontal = 16.dp)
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
                        color = mutedText,
                        fontSize = 13.sp
                    )
                )
            }
        } else if (sortedTasks.isEmpty() && snapshot.recentNotifications.isEmpty()) {
            Column(
                modifier = GlanceModifier
                    .fillMaxSize()
                    .padding(horizontal = 16.dp)
                    .clickable(actionStartActivity(openHome)),
                verticalAlignment = Alignment.CenterVertically,
                horizontalAlignment = Alignment.CenterHorizontally
            ) {
                Text(
                    text = "All caught up",
                    style = TextStyle(
                        color = mutedText,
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
                        "$renderVersion:${item.docId}:${item.taskId}:${item.occurrenceKey}:${item.dueAtMs}:$state:$busy:${item.completedCount}:${item.scheduleSummary}:${item.nextAssigneeName}:${item.assigneePoolCount}".hashCode().toLong()
                    }
                ) { index, task ->
                    val state = classifyTaskVisualState(task, nowMs)
                    val isChecked = WidgetSnapshotStore.isTaskChecked(task, nowMs)
                    val isBusy = task.isCompleting &&
                        (task.completingAtMs <= 0L || nowMs - task.completingAtMs < WidgetSnapshotStore.STALE_COMPLETING_MS)
                    val cardBg = when (state) {
                        WidgetTaskVisualState.OVERDUE -> overdueRowBg
                        WidgetTaskVisualState.DUE_NOW, WidgetTaskVisualState.PENDING_UNDO -> dueRowBg
                        WidgetTaskVisualState.DONE, WidgetTaskVisualState.PENDING_COMPLETE -> doneRowBg
                        WidgetTaskVisualState.UPCOMING -> upcomingRowBg
                    }
                    val badgeBg = when (state) {
                        WidgetTaskVisualState.OVERDUE -> overdueBadgeBg
                        WidgetTaskVisualState.DUE_NOW -> dueBadgeBg
                        WidgetTaskVisualState.DONE -> doneBadgeBg
                        WidgetTaskVisualState.PENDING_COMPLETE, WidgetTaskVisualState.PENDING_UNDO -> pendingBadgeBg
                        WidgetTaskVisualState.UPCOMING -> upcomingBadgeBg
                    }
                    val badgeFg = when (state) {
                        WidgetTaskVisualState.OVERDUE -> overdueFg
                        WidgetTaskVisualState.DUE_NOW -> dueFg
                        WidgetTaskVisualState.DONE -> doneFg
                        WidgetTaskVisualState.PENDING_COMPLETE, WidgetTaskVisualState.PENDING_UNDO -> pendingFg
                        WidgetTaskVisualState.UPCOMING -> upcomingFg
                    }
                    val toggleIcon = if (isChecked) {
                        R.drawable.widget_checkbox_checked
                    } else {
                        R.drawable.widget_checkbox_unchecked
                    }
                    val toggleTint = when (state) {
                        WidgetTaskVisualState.OVERDUE -> overdueFg
                        WidgetTaskVisualState.DUE_NOW -> dueFg
                        WidgetTaskVisualState.DONE -> doneFg
                        WidgetTaskVisualState.PENDING_COMPLETE -> pendingFg
                        WidgetTaskVisualState.PENDING_UNDO -> pendingFg
                        WidgetTaskVisualState.UPCOMING -> checkboxOutline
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
                                .padding(start = 6.dp, end = 10.dp, top = 7.dp, bottom = 7.dp),
                            verticalAlignment = Alignment.Top
                        ) {
                            Box(
                                modifier = GlanceModifier
                                    .size(36.dp)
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
                                                mutedText
                                            } else {
                                                primaryText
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
                                                WidgetTaskVisualState.OVERDUE -> overdueFg
                                                WidgetTaskVisualState.DUE_NOW -> dueFg
                                                WidgetTaskVisualState.PENDING_COMPLETE,
                                                WidgetTaskVisualState.PENDING_UNDO -> pendingFg
                                                WidgetTaskVisualState.DONE -> doneFg
                                                WidgetTaskVisualState.UPCOMING -> mutedText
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
                                            color = mutedText,
                                            fontSize = 10.sp,
                                            fontWeight = FontWeight.Normal
                                        )
                                    )
                                }
                            }
                        }
                        if (index < sortedTasks.lastIndex) {
                            Box(
                                modifier = GlanceModifier
                                    .fillMaxWidth()
                                    .height(1.dp)
                                    .background(rowDivider)
                            ) {}
                        }
                    }
                }
                if (sortedTasks.isEmpty()) {
                    itemsIndexed(
                        items = snapshot.recentNotifications,
                        itemId = { _, item -> "$renderVersion:${item.id}".hashCode().toLong() }
                    ) { index, notif ->
                        Column(modifier = GlanceModifier.fillMaxWidth()) {
                            Column(
                                modifier = GlanceModifier
                                    .fillMaxWidth()
                                    .background(upcomingRowBg)
                                    .padding(horizontal = 12.dp, vertical = 7.dp)
                                    .clickable(actionStartActivity(openRouteIntent(context, notif.url)))
                            ) {
                                Text(
                                    text = notif.title,
                                    maxLines = 1,
                                    style = TextStyle(
                                        color = primaryText,
                                        fontSize = 13.sp,
                                        fontWeight = FontWeight.Medium
                                    )
                                )
                                if (notif.body.isNotBlank()) {
                                    Text(
                                        text = notif.body,
                                        maxLines = 1,
                                        style = TextStyle(
                                            color = mutedText,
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
                                        .background(rowDivider)
                                ) {}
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
            }
            if (cadence.isNotEmpty()) parts.add(cadence)
            parts.joinToString(" · ")
        }
        WidgetTaskVisualState.PENDING_UNDO -> {
            val parts = mutableListOf<String>()
            if (dueDateLabel.isNotEmpty()) parts.add(dueDateLabel)
            if (cadence.isNotEmpty()) parts.add(cadence)
            parts.joinToString(" · ")
        }
        WidgetTaskVisualState.DONE -> {
            val parts = mutableListOf<String>()
            if (dueDateLabel.isNotEmpty()) parts.add("Next $dueDateLabel")
            if (cadence.isNotEmpty()) parts.add(cadence)
            parts.joinToString(" · ")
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
