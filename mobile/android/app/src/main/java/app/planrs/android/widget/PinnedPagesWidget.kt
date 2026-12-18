package app.planrs.android.widget

import android.appwidget.AppWidgetManager
import android.content.Context
import android.content.Intent
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.glance.GlanceId
import androidx.glance.GlanceModifier
import androidx.glance.GlanceTheme
import androidx.glance.action.clickable
import androidx.glance.appwidget.GlanceAppWidget
import androidx.glance.appwidget.GlanceAppWidgetManager
import androidx.glance.appwidget.GlanceAppWidgetReceiver
import androidx.glance.appwidget.action.actionStartActivity
import androidx.glance.appwidget.cornerRadius
import androidx.glance.appwidget.lazy.LazyColumn
import androidx.glance.appwidget.lazy.items
import androidx.glance.appwidget.provideContent
import androidx.glance.background
import androidx.glance.currentState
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
import app.planrs.android.R
import app.planrs.android.push.RecurringCheckWorker

class PinnedPagesWidgetReceiver : GlanceAppWidgetReceiver() {
    override val glanceAppWidget: GlanceAppWidget = PinnedPagesWidget()

    override fun onDeleted(context: Context, appWidgetIds: IntArray) {
        super.onDeleted(context, appWidgetIds)
        WidgetThemeStore.deleteConfigs(context, appWidgetIds)
    }
}

class PinnedPagesWidget : GlanceAppWidget() {
    override suspend fun provideGlance(context: Context, id: GlanceId) {
        val appWidgetId = try {
            GlanceAppWidgetManager(context).getAppWidgetId(id)
        } catch (_: Exception) {
            AppWidgetManager.INVALID_APPWIDGET_ID
        }
        provideContent {
            val stateRevision = currentState(WidgetSnapshotStore.KEY_WIDGET_REVISION) ?: 0L
            val liveRevision by WidgetSnapshotStore.revisionFlow.collectAsState()
            val renderVersion = maxOf(stateRevision, liveRevision)
            val snapshot = WidgetSnapshotStore.read(context)
            val hasSession = RecurringCheckWorker.hasSessionCookie(context)
            val themeConfig = WidgetThemeStore.readConfig(
                context,
                appWidgetId,
                WidgetThemeStore.DEFAULT_PINNED_CORNER_RADIUS_DP
            )
            val appTheme = WidgetThemeStore.readAppTheme(context)
            val theme = WidgetThemeStore.resolveTheme(themeConfig, appTheme)
            GlanceTheme {
                PinnedPagesWidgetContent(
                    context = context,
                    snapshot = snapshot,
                    hasSession = hasSession,
                    renderVersion = renderVersion,
                    theme = theme,
                    cornerRadiusDp = WidgetThemeStore.clampCornerRadiusDp(themeConfig.cornerRadiusDp)
                )
            }
        }
    }
}

@Composable
private fun PinnedPagesWidgetContent(
    context: Context,
    snapshot: WidgetSnapshot?,
    hasSession: Boolean,
    renderVersion: Long,
    theme: ResolvedWidgetTheme,
    cornerRadiusDp: Int
) {
    val openHome = Intent(context, MainActivity::class.java).apply {
        flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_NEW_TASK
        putExtra(MainActivity.EXTRA_ROUTE, "/#/")
    }
    val surfaceBg = if (theme.useMaterialSurface) GlanceTheme.colors.surface else theme.surface.toColorProvider()
    val primaryText = if (theme.useMaterialSurface) GlanceTheme.colors.onSurface else theme.text.toColorProvider()
    val mutedText = if (theme.useMaterialSurface) GlanceTheme.colors.onSurfaceVariant else theme.muted.toColorProvider()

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
            .padding(12.dp)
    ) {
        Text(
            text = "Pinned pages",
            style = TextStyle(
                color = primaryText,
                fontSize = 15.sp,
                fontWeight = FontWeight.Bold
            ),
            modifier = GlanceModifier
                .fillMaxWidth()
                .clickable(
                    onClick = actionStartActivity(openHome),
                    rippleOverride = R.drawable.widget_no_ripple
                )
        )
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
                    text = if (hasSession) "Open planrs to sync pinned pages" else "Sign in to planrs",
                    style = TextStyle(
                        color = mutedText,
                        fontSize = 13.sp
                    )
                )
            }
        } else if (snapshot.pinnedPages.isEmpty()) {
            Column(
                modifier = GlanceModifier
                    .fillMaxSize()
                    .clickable(actionStartActivity(openHome)),
                verticalAlignment = Alignment.CenterVertically,
                horizontalAlignment = Alignment.CenterHorizontally
            ) {
                Text(
                    text = "Pin pages offline to see shortcuts here",
                    style = TextStyle(
                        color = mutedText,
                        fontSize = 12.sp
                    )
                )
            }
        } else {
            LazyColumn(modifier = GlanceModifier.fillMaxSize()) {
                items(snapshot.pinnedPages, itemId = { "$renderVersion:${it.docId}".hashCode().toLong() }) { page ->
                    val intent = Intent(context, MainActivity::class.java).apply {
                        flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_NEW_TASK
                        putExtra(MainActivity.EXTRA_ROUTE, page.url)
                    }
                    Row(
                        modifier = GlanceModifier
                            .fillMaxWidth()
                            .padding(vertical = 5.dp)
                            .clickable(actionStartActivity(intent)),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Text(
                            text = page.icon ?: "📄",
                            style = TextStyle(fontSize = 14.sp)
                        )
                        Spacer(modifier = GlanceModifier.width(8.dp))
                        Text(
                            text = page.title,
                            maxLines = 1,
                            style = TextStyle(
                                color = primaryText,
                                fontSize = 13.sp,
                                fontWeight = FontWeight.Medium
                            ),
                            modifier = GlanceModifier.defaultWeight()
                        )
                    }
                }
            }
        }
    }
}
