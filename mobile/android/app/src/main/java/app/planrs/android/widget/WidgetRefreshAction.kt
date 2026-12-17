package app.planrs.android.widget

import android.content.Context
import androidx.glance.GlanceId
import androidx.glance.action.ActionParameters
import androidx.glance.appwidget.action.ActionCallback
import app.planrs.android.push.RecurringCheckWorker
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

class WidgetRefreshAction : ActionCallback {
    override suspend fun onAction(
        context: Context,
        glanceId: GlanceId,
        parameters: ActionParameters
    ) {
        WidgetSnapshotStore.setSyncing(context, true)
        WidgetSnapshotStore.refreshDueTasksWidgets(context)
        try {
            withContext(Dispatchers.IO) {
                RecurringCheckWorker.syncNow(context)
            }
        } finally {
            WidgetSnapshotStore.setSyncing(context, false)
            WidgetSnapshotStore.refreshDueTasksWidgets(context)
        }
    }
}
