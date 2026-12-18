package app.planrs.android.widget

import android.content.Context
import androidx.glance.GlanceId
import androidx.glance.action.ActionParameters
import androidx.glance.appwidget.action.ActionCallback
import app.planrs.android.push.RecurringCheckWorker
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

class WidgetRefreshAction : ActionCallback {
    override suspend fun onAction(
        context: Context,
        glanceId: GlanceId,
        parameters: ActionParameters
    ) {
        if (WidgetSnapshotStore.manualSyncingFlow.value) return
        WidgetSnapshotStore.setManualSyncing(true)
        WidgetSnapshotStore.setSyncing(context, true)
        WidgetSnapshotStore.refreshDueTasksWidgets(context)
        try {
            coroutineScope {
                val minSpin = launch { delay(MIN_SPIN_DURATION_MS) }
                withContext(Dispatchers.IO) {
                    RecurringCheckWorker.syncNow(context)
                }
                minSpin.join()
            }
        } finally {
            WidgetSnapshotStore.setManualSyncing(false)
            WidgetSnapshotStore.setSyncing(context, false)
            WidgetSnapshotStore.refreshDueTasksWidgets(context)
        }
    }

    companion object {
        private const val MIN_SPIN_DURATION_MS = 750L
    }
}
