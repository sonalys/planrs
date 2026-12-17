package app.planrs.android.widget

import android.content.Context
import android.content.Intent
import androidx.compose.runtime.Composable
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.glance.GlanceId
import androidx.glance.GlanceModifier
import androidx.glance.GlanceTheme
import androidx.glance.action.clickable
import androidx.glance.appwidget.GlanceAppWidget
import androidx.glance.appwidget.GlanceAppWidgetReceiver
import androidx.glance.appwidget.action.actionRunCallback
import androidx.glance.appwidget.action.actionStartActivity
import androidx.glance.appwidget.cornerRadius
import androidx.glance.appwidget.lazy.LazyColumn
import androidx.glance.appwidget.lazy.items
import androidx.glance.appwidget.provideContent
import androidx.glance.background
import androidx.glance.layout.Alignment
import androidx.glance.layout.Column
import androidx.glance.layout.Row
import androidx.glance.layout.Spacer
import androidx.glance.layout.fillMaxSize
import androidx.glance.layout.fillMaxWidth
import androidx.glance.layout.height
import androidx.glance.layout.padding
import androidx.glance.layout.width
import androidx.glance.text.FontWeight
import androidx.glance.text.Text
import androidx.glance.text.TextStyle
import app.planrs.android.MainActivity
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

class DueTasksWidgetReceiver : GlanceAppWidgetReceiver() {
    override val glanceAppWidget: GlanceAppWidget = DueTasksWidget()
}

class DueTasksWidget : GlanceAppWidget() {
    override suspend fun provideGlance(context: Context, id: GlanceId) {
        val snapshot = WidgetSnapshotStore.read(context)
        provideContent {
            GlanceTheme {
                DueTasksWidgetContent(context = context, snapshot = snapshot)
            }
        }
    }
}

@Composable
private fun DueTasksWidgetContent(
    context: Context,
    snapshot: WidgetSnapshot?
) {
    val openHome = openRouteIntent(context, "/#/")
    val openNotifications = openRouteIntent(context, "/#/notifications")

    Column(
        modifier = GlanceModifier
            .fillMaxSize()
            .background(GlanceTheme.colors.surface)
            .cornerRadius(16.dp)
            .padding(12.dp)
    ) {
        Row(
            modifier = GlanceModifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically
        ) {
            Text(
                text = "planrs",
                style = TextStyle(
                    color = GlanceTheme.colors.onSurface,
                    fontSize = 15.sp,
                    fontWeight = FontWeight.Bold
                ),
                modifier = GlanceModifier
                    .defaultWeight()
                    .clickable(actionStartActivity(openHome))
            )
            if (snapshot != null && snapshot.unreadCount > 0) {
                Text(
                    text = "${snapshot.unreadCount} unread",
                    style = TextStyle(
                        color = GlanceTheme.colors.primary,
                        fontSize = 12.sp,
                        fontWeight = FontWeight.Medium
                    ),
                    modifier = GlanceModifier
                        .clickable(actionStartActivity(openNotifications))
                        .padding(horizontal = 6.dp, vertical = 2.dp)
                )
                Spacer(modifier = GlanceModifier.width(4.dp))
            }
            Text(
                text = "↻",
                style = TextStyle(
                    color = GlanceTheme.colors.onSurfaceVariant,
                    fontSize = 15.sp
                ),
                modifier = GlanceModifier
                    .clickable(actionRunCallback<WidgetRefreshAction>())
                    .padding(horizontal = 6.dp, vertical = 2.dp)
            )
        }

        Spacer(modifier = GlanceModifier.height(8.dp))

        if (snapshot == null) {
            Column(
                modifier = GlanceModifier
                    .fillMaxSize()
                    .clickable(actionStartActivity(openHome)),
                verticalAlignment = Alignment.CenterVertically,
                horizontalAlignment = Alignment.CenterHorizontally
            ) {
                Text(
                    text = "Sign in to planrs",
                    style = TextStyle(
                        color = GlanceTheme.colors.onSurfaceVariant,
                        fontSize = 13.sp
                    )
                )
            }
        } else if (snapshot.dueTasks.isEmpty() && snapshot.recentNotifications.isEmpty()) {
            Column(
                modifier = GlanceModifier
                    .fillMaxSize()
                    .clickable(actionStartActivity(openHome)),
                verticalAlignment = Alignment.CenterVertically,
                horizontalAlignment = Alignment.CenterHorizontally
            ) {
                Text(
                    text = "No upcoming tasks",
                    style = TextStyle(
                        color = GlanceTheme.colors.onSurfaceVariant,
                        fontSize = 13.sp
                    )
                )
            }
        } else {
            val nowMs = System.currentTimeMillis()
            LazyColumn(modifier = GlanceModifier.fillMaxSize()) {
                items(snapshot.dueTasks, itemId = { it.taskId.hashCode().toLong() }) { task ->
                    Row(
                        modifier = GlanceModifier
                            .fillMaxWidth()
                            .padding(vertical = 4.dp)
                            .clickable(actionStartActivity(openRouteIntent(context, task.url))),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Column(modifier = GlanceModifier.defaultWeight()) {
                            Text(
                                text = task.title,
                                maxLines = 1,
                                style = TextStyle(
                                    color = GlanceTheme.colors.onSurface,
                                    fontSize = 13.sp,
                                    fontWeight = FontWeight.Medium
                                )
                            )
                            Text(
                                text = formatDueLabel(task.dueAtMs, nowMs),
                                maxLines = 1,
                                style = TextStyle(
                                    color = if (task.dueAtMs <= nowMs) {
                                        GlanceTheme.colors.error
                                    } else {
                                        GlanceTheme.colors.onSurfaceVariant
                                    },
                                    fontSize = 11.sp
                                )
                            )
                        }
                    }
                }
                if (snapshot.dueTasks.isEmpty()) {
                    items(snapshot.recentNotifications, itemId = { it.id.hashCode().toLong() }) { notif ->
                        Column(
                            modifier = GlanceModifier
                                .fillMaxWidth()
                                .padding(vertical = 4.dp)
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
                    }
                }
            }
        }
    }
}

private fun openRouteIntent(context: Context, route: String): Intent {
    return Intent(context, MainActivity::class.java).apply {
        flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_NEW_TASK
        putExtra(MainActivity.EXTRA_ROUTE, route)
    }
}

private fun formatDueLabel(dueAtMs: Long, nowMs: Long): String {
    if (dueAtMs <= 0L) return ""
    val formatter = SimpleDateFormat("MMM d, HH:mm", Locale.getDefault())
    val formatted = formatter.format(Date(dueAtMs))
    return if (dueAtMs <= nowMs) "Overdue · $formatted" else formatted
}
