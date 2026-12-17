package app.planrs.android.widget

import android.content.Context
import androidx.glance.GlanceId
import androidx.glance.action.ActionParameters
import androidx.glance.appwidget.action.ActionCallback
import androidx.glance.appwidget.updateAll
import app.planrs.android.push.RecurringCheckWorker

class WidgetRefreshAction : ActionCallback {
    override suspend fun onAction(
        context: Context,
        glanceId: GlanceId,
        parameters: ActionParameters
    ) {
        WidgetSnapshotStore.setStatusMessage(context, "Syncing…")
        DueTasksWidget().updateAll(context)
        RecurringCheckWorker.enqueueImmediateRefresh(context)
    }
}
