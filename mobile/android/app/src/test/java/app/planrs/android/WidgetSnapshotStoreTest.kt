package app.planrs.android.widget

import app.planrs.android.push.RecurringCheckWorker
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files

class WidgetSnapshotStoreTest {
    @Test
    fun roundTripsSnapshotJsonThroughDiskAtomically() {
        val dir = Files.createTempDirectory("planrs-widget-test").toFile()
        try {
            val file = File(dir, "widget_snapshot.json")
            val original = WidgetSnapshot(
                serverOrigin = "https://notes.example.com",
                updatedAtMs = 1_797_520_000_000L,
                unreadCount = 3,
                dueTasks = listOf(
                    WidgetDueTask(
                        docId = "doc-1",
                        taskId = "task-1",
                        title = "Weekly review",
                        dueAtMs = 1_797_523_600_000L,
                        url = "/#/p/doc-1",
                        occurrenceKey = "count:1@1797523600000",
                        dedupKey = "recurring:doc-1:Task due: Weekly review:count:1@1797523600000",
                        documentTitle = "Team Ops",
                        status = "done",
                        completedCount = 2L,
                        lastCompletionId = "comp-2",
                        isCompleting = true,
                        completingAtMs = 1_797_520_001_000L,
                        pendingAction = PendingTaskOpKind.COMPLETE
                    )
                ),
                pinnedPages = listOf(
                    WidgetPinnedPage("doc-2", "Roadmap", "🗺️", "/#/p/doc-2")
                ),
                recentNotifications = listOf(
                    WidgetNotification("n-1", "Mention", "Check Q4 notes", "/#/notifications")
                ),
                statusMessage = "Done · Weekly review",
                statusMessageAtMs = 1_797_520_002_000L
            )

            WidgetSnapshotStore.saveRawJsonToFile(file, WidgetSnapshotStore.serialize(original))
            val loaded = WidgetSnapshotStore.readFromFile(file)
            assertNotNull(loaded)
            assertEquals(original, loaded)

            file.delete()
            assertNull(WidgetSnapshotStore.readFromFile(file))
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun completedTasksRemainCheckedUntilDueAndUndoRestoresDueState() {
        val nowMs = 2_050_000L
        val snapshot = WidgetSnapshot(
            serverOrigin = "https://notes.example.com",
            updatedAtMs = 1_000_000L,
            unreadCount = 0,
            dueTasks = listOf(
                WidgetDueTask(
                    docId = "doc-1",
                    taskId = "task-1",
                    title = "Water plants",
                    dueAtMs = 2_000_000L,
                    url = "/#/p/doc-1/b/task-1",
                    occurrenceKey = "count:1@2000000",
                    dedupKey = "d1",
                    status = "overdue"
                ),
                WidgetDueTask(
                    docId = "doc-1",
                    taskId = "task-2",
                    title = "Feed cat",
                    dueAtMs = 3_000_000L,
                    url = "/#/p/doc-1/b/task-2",
                    occurrenceKey = "count:1@3000000",
                    dedupKey = "d2",
                    status = "upcoming"
                )
            ),
            pinnedPages = emptyList(),
            recentNotifications = emptyList()
        )

        val optimistic = WidgetSnapshotStore.markTaskCompleting(snapshot, "doc-1", "task-1", true, nowMs)
        assertTrue(optimistic.dueTasks[0].isCompleting)
        assertTrue(WidgetSnapshotStore.isTaskChecked(optimistic.dueTasks[0], nowMs))
        assertFalse(WidgetSnapshotStore.isTaskChecked(optimistic.dueTasks[1], nowMs))

        val completed = WidgetSnapshotStore.applyTaskCompletion(
            snapshot = optimistic,
            docId = "doc-1",
            taskId = "task-1",
            nextDueAtMs = 5_000_000L,
            nextOccurrenceKey = "count:2@5000000",
            nextDedupKey = "d1-next",
            title = "Water plants",
            nowMs = nowMs,
            assignedToUser = false,
            nextStatus = "done",
            completedCount = 1L,
            completionId = "comp-1",
            statusMessage = "Done · Water plants"
        )
        assertEquals(nowMs, completed.updatedAtMs)
        assertEquals(listOf("task-2", "task-1"), completed.dueTasks.map { it.taskId })
        val doneTask = completed.dueTasks[1]
        assertEquals("done", doneTask.status)
        assertEquals("comp-1", doneTask.lastCompletionId)
        assertEquals(1L, doneTask.completedCount)
        assertTrue(WidgetSnapshotStore.isTaskChecked(doneTask, nowMs))
        assertFalse(WidgetSnapshotStore.isTaskChecked(doneTask, 5_000_000L))

        val undone = WidgetSnapshotStore.applyTaskUndo(
            snapshot = completed,
            docId = "doc-1",
            taskId = "task-1",
            nextDueAtMs = 2_000_000L,
            nextOccurrenceKey = "count:1@2000000",
            nextDedupKey = "d1",
            title = "Water plants",
            nowMs = nowMs + 1_000L,
            assignedToUser = true,
            nextStatus = "overdue",
            completedCount = 0L,
            lastCompletionId = "",
            statusMessage = "Undone · Water plants"
        )
        assertEquals(listOf("task-1", "task-2"), undone.dueTasks.map { it.taskId })
        assertFalse(WidgetSnapshotStore.isTaskChecked(undone.dueTasks[0], nowMs + 1_000L))
        assertEquals("overdue", undone.dueTasks[0].status)
    }

    @Test
    fun pendingOfflineOpsRoundTripAndOverlayCheckedState() {
        val dir = Files.createTempDirectory("planrs-pending-ops-test").toFile()
        try {
            val opsFile = File(dir, "widget_pending_ops.json")
            val ops = listOf(
                PendingTaskOp(
                    kind = PendingTaskOpKind.COMPLETE,
                    docId = "doc-1",
                    taskId = "task-1",
                    title = "Water plants",
                    occurrenceKey = "count:1@2000000",
                    dedupKey = "d1",
                    createdAtMs = 2_050_000L
                ),
                PendingTaskOp(
                    kind = PendingTaskOpKind.UNDO,
                    docId = "doc-1",
                    taskId = "task-2",
                    title = "Feed cat",
                    occurrenceKey = "count:2@5000000",
                    dedupKey = "d2",
                    completionId = "comp-1",
                    completedCount = 1L,
                    createdAtMs = 2_051_000L
                )
            )
            WidgetSnapshotStore.savePendingOpsToFile(opsFile, ops)
            val loaded = WidgetSnapshotStore.readPendingOpsFromFile(opsFile)
            assertEquals(ops, loaded)

            val snapshot = WidgetSnapshot(
                serverOrigin = "https://notes.example.com",
                updatedAtMs = 2_000_000L,
                unreadCount = 0,
                dueTasks = listOf(
                    WidgetDueTask("doc-1", "task-1", "Water plants", 2_000_000L, "/#/p/doc-1/b/task-1", status = "overdue"),
                    WidgetDueTask("doc-1", "task-2", "Feed cat", 5_000_000L, "/#/p/doc-1/b/task-2", status = "done", completedCount = 1L, lastCompletionId = "comp-1")
                ),
                pinnedPages = emptyList(),
                recentNotifications = emptyList()
            )
            val overlaid = WidgetSnapshotStore.applyPendingOverlays(snapshot, loaded, 2_060_000L)
            assertEquals(listOf("task-2", "task-1"), overlaid.dueTasks.map { it.taskId })
            assertFalse(WidgetSnapshotStore.isTaskChecked(overlaid.dueTasks[0], 2_060_000L))
            assertTrue(WidgetSnapshotStore.isTaskChecked(overlaid.dueTasks[1], 2_060_000L))

            WidgetSnapshotStore.savePendingOpsToFile(opsFile, emptyList())
            assertTrue(WidgetSnapshotStore.readPendingOpsFromFile(opsFile).isEmpty())
            assertFalse(opsFile.exists())
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun refreshScheduleCapsAtThirtyMinutesAndHandlesSignedInNullSnapshot() {
        val now = 10_000_000L
        val sixMin = 6L * 60L * 1000L
        val twoHours = 120L * 60L * 1000L
        val thirtyMin = RecurringCheckWorker.MAX_REFRESH_INTERVAL_MS

        assertEquals(
            sixMin,
            RecurringCheckWorker.computeNextRefreshDelayMs(listOf(now + sixMin, now + twoHours), now, now - 60_000L)
        )
        assertEquals(
            thirtyMin,
            RecurringCheckWorker.computeNextRefreshDelayMs(listOf(now + twoHours), now, now - 60_000L)
        )
        assertEquals(
            RecurringCheckWorker.MIN_ONE_SHOT_DELAY_MS,
            RecurringCheckWorker.computeNextRefreshDelayMs(listOf(now - 10_000L), now, now - 60_000L)
        )
        assertEquals(
            sixMin,
            RecurringCheckWorker.computeNextRefreshDelayMs(listOf(now - 120_000L, now + sixMin), now, now - 60_000L)
        )
        assertNull(
            RecurringCheckWorker.computeNextRefreshDelayMs(listOf(now - 120_000L), now, now - 60_000L)
        )

        assertFalse(RecurringCheckWorker.shouldRefreshOnWidgetUpdate(null, now, hasSessionCookie = false))
        assertTrue(RecurringCheckWorker.shouldRefreshOnWidgetUpdate(null, now, hasSessionCookie = true))
        assertTrue(RecurringCheckWorker.shouldRefreshOnWidgetUpdate(null, now, hasSessionCookie = false, hasPendingOps = true))

        val freshSnapshot = WidgetSnapshot(
            serverOrigin = "https://notes.example.com",
            updatedAtMs = now - 5L * 60L * 1000L,
            unreadCount = 0,
            dueTasks = listOf(WidgetDueTask("doc-1", "task-1", "Soon", now + sixMin, "/#/p/doc-1")),
            pinnedPages = emptyList(),
            recentNotifications = emptyList()
        )
        assertFalse(RecurringCheckWorker.shouldRefreshOnWidgetUpdate(freshSnapshot, now))

        val deadlineCrossed = freshSnapshot.copy(
            dueTasks = listOf(WidgetDueTask("doc-1", "task-1", "Now due", now - 1_000L, "/#/p/doc-1"))
        )
        assertTrue(RecurringCheckWorker.shouldRefreshOnWidgetUpdate(deadlineCrossed, now))

        val staleSnapshot = freshSnapshot.copy(updatedAtMs = now - thirtyMin)
        assertTrue(RecurringCheckWorker.shouldRefreshOnWidgetUpdate(staleSnapshot, now))
    }
}
