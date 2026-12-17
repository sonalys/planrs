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
                        scheduleSummary = "Every day",
                        scheduleMode = "fixed",
                        rotationMode = "rotate",
                        assigneeName = "alice",
                        nextAssigneeName = "bob",
                        rotatesToOther = true,
                        assigneePool = listOf("alice", "bob", "carol"),
                        assigneePoolCount = 3,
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
            assignedToUser = true,
            nextStatus = "done",
            completedCount = 1L,
            completionId = "comp-1",
            statusMessage = "Done · Water plants",
            scheduleSummary = "Every hour"
        )
        assertEquals(nowMs, completed.updatedAtMs)
        assertEquals(listOf("task-2", "task-1"), completed.dueTasks.map { it.taskId })
        val doneTask = completed.dueTasks[1]
        assertEquals("done", doneTask.status)
        assertEquals("comp-1", doneTask.lastCompletionId)
        assertEquals(1L, doneTask.completedCount)
        assertEquals("Every hour", doneTask.scheduleSummary)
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
    fun rotatingTaskHeldCompletedOfflineUntilSyncConfirmsReassignment() {
        val nowMs = 3_000_000L
        val rotatingTask = WidgetDueTask(
            docId = "doc-1",
            taskId = "task-rotate",
            title = "Take out trash",
            dueAtMs = nowMs - 300_000L,
            url = "/#/p/doc-1/b/task-rotate",
            occurrenceKey = "count:1@2700000",
            dedupKey = "d-rot",
            documentTitle = "Home Chores",
            status = "overdue",
            scheduleSummary = "Every week",
            scheduleMode = "fixed",
            rotationMode = "rotate",
            assigneeName = "alice",
            nextAssigneeName = "bob",
            rotatesToOther = true,
            assigneePool = listOf("alice", "bob", "carol"),
            assigneePoolCount = 4
        )
        val otherTask = WidgetDueTask(
            docId = "doc-1",
            taskId = "task-keep",
            title = "Water plants",
            dueAtMs = nowMs + 7_200_000L,
            url = "/#/p/doc-1/b/task-keep",
            status = "upcoming",
            rotationMode = "unassigned"
        )
        val initial = WidgetSnapshot(
            serverOrigin = "https://notes.example.com",
            updatedAtMs = nowMs,
            unreadCount = 0,
            dueTasks = listOf(rotatingTask, otherTask),
            pinnedPages = emptyList(),
            recentNotifications = emptyList()
        )

        val offlineHeld = WidgetSnapshotStore.markTaskPendingOffline(
            snapshot = initial,
            docId = "doc-1",
            taskId = "task-rotate",
            kind = PendingTaskOpKind.COMPLETE,
            statusMessage = "Offline · Next: bob · Tap to undo",
            nowMs = nowMs
        )
        assertEquals(listOf("task-keep", "task-rotate"), offlineHeld.dueTasks.map { it.taskId })
        val heldTask = offlineHeld.dueTasks[1]
        assertTrue(WidgetSnapshotStore.isTaskChecked(heldTask, nowMs))
        assertEquals(WidgetTaskVisualState.PENDING_COMPLETE, classifyTaskVisualState(heldTask, nowMs))
        assertEquals("Offline", formatTaskStatusBadge(heldTask, WidgetTaskVisualState.PENDING_COMPLETE, false, nowMs))
        assertEquals("Next: bob · Tap to undo", formatTaskScheduleLine(heldTask, WidgetTaskVisualState.PENDING_COMPLETE, false, nowMs))
        assertEquals("Pool: alice, bob, carol +1 · Home Chores", formatTaskMetaLine(heldTask, WidgetTaskVisualState.PENDING_COMPLETE))

        val pendingOps = listOf(
            PendingTaskOp(
                kind = PendingTaskOpKind.COMPLETE,
                docId = "doc-1",
                taskId = "task-rotate",
                title = "Take out trash",
                occurrenceKey = "count:1@2700000",
                dedupKey = "d-rot",
                createdAtMs = nowMs
            )
        )
        val partialWithoutRotating = initial.copy(dueTasks = listOf(otherTask))
        val preservedOffline = WidgetSnapshotStore.applyPendingOverlays(
            snapshot = partialWithoutRotating,
            pending = pendingOps,
            nowMs = nowMs + 5_000L,
            previousTasks = offlineHeld.dueTasks
        )
        assertEquals(listOf("task-keep", "task-rotate"), preservedOffline.dueTasks.map { it.taskId })
        assertEquals(PendingTaskOpKind.COMPLETE, preservedOffline.dueTasks[1].pendingAction)

        val confirmedRotatedOnline = WidgetSnapshotStore.applyTaskCompletion(
            snapshot = initial,
            docId = "doc-1",
            taskId = "task-rotate",
            nextDueAtMs = nowMs + 86_400_000L,
            nextOccurrenceKey = "count:2@89400000",
            nextDedupKey = "d-rot-2",
            title = "Take out trash",
            nowMs = nowMs,
            assignedToUser = false,
            nextStatus = "done",
            completedCount = 1L,
            completionId = "comp-rot-1",
            statusMessage = "Done · Take out trash · Next: bob"
        )
        assertEquals(listOf("task-keep"), confirmedRotatedOnline.dueTasks.map { it.taskId })
        assertEquals("Done · Take out trash · Next: bob", confirmedRotatedOnline.statusMessage)
    }

    @Test
    fun formatsWebParityBadgesSchedulesAndAssigneeMetaLines() {
        val nowMs = 1_797_530_000_000L
        val overdueRotating = WidgetDueTask(
            docId = "doc-1",
            taskId = "t-1",
            title = "Cleaning",
            dueAtMs = nowMs - 5L * 60_000L,
            url = "/#/p/doc-1/b/t-1",
            documentTitle = "Home",
            status = "overdue",
            scheduleSummary = "Every minute",
            scheduleMode = "after_completion",
            rotationMode = "rotate",
            assigneeName = "alice",
            nextAssigneeName = "bob",
            rotatesToOther = true,
            assigneePool = listOf("alice", "bob"),
            assigneePoolCount = 2
        )
        assertEquals(WidgetTaskVisualState.OVERDUE, classifyTaskVisualState(overdueRotating, nowMs))
        assertEquals("Overdue", formatTaskStatusBadge(overdueRotating, WidgetTaskVisualState.OVERDUE, false, nowMs))
        val overdueSchedule = formatTaskScheduleLine(overdueRotating, WidgetTaskVisualState.OVERDUE, false, nowMs)
        assertTrue(overdueSchedule.startsWith("5m ago · "))
        assertTrue(overdueSchedule.endsWith(" · Every minute"))
        assertEquals(
            "Next: bob · Pool: alice, bob · After done · Home",
            formatTaskMetaLine(overdueRotating, WidgetTaskVisualState.OVERDUE)
        )

        val upcomingRandom = WidgetDueTask(
            docId = "doc-1",
            taskId = "t-2",
            title = "Deploy check",
            dueAtMs = nowMs + 2L * 3_600_000L,
            url = "/#/p/doc-1/b/t-2",
            documentTitle = "Ops",
            status = "upcoming",
            scheduleSummary = "Daily · 09:00",
            scheduleMode = "fixed",
            rotationMode = "random",
            assigneePool = listOf("alice", "bob", "carol", "dave"),
            assigneePoolCount = 5
        )
        assertEquals(WidgetTaskVisualState.UPCOMING, classifyTaskVisualState(upcomingRandom, nowMs))
        assertEquals("In 2h", formatTaskStatusBadge(upcomingRandom, WidgetTaskVisualState.UPCOMING, false, nowMs))
        assertEquals(
            "Random · alice, bob, carol +2 · Ops",
            formatTaskMetaLine(upcomingRandom, WidgetTaskVisualState.UPCOMING)
        )

        val doneUnassigned = WidgetDueTask(
            docId = "doc-1",
            taskId = "t-3",
            title = "Water plants",
            dueAtMs = nowMs + 24L * 3_600_000L,
            url = "/#/p/doc-1/b/t-3",
            documentTitle = "Home",
            status = "done",
            scheduleSummary = "Every day",
            rotationMode = "unassigned"
        )
        assertEquals(WidgetTaskVisualState.DONE, classifyTaskVisualState(doneUnassigned, nowMs))
        assertEquals("Done", formatTaskStatusBadge(doneUnassigned, WidgetTaskVisualState.DONE, false, nowMs))
        assertEquals(
            "Tap to undo · Anyone · Home",
            formatTaskMetaLine(doneUnassigned, WidgetTaskVisualState.DONE)
        )

        val fixedSingle = WidgetDueTask(
            docId = "doc-1",
            taskId = "t-4",
            title = "Review inbox",
            dueAtMs = nowMs,
            url = "/#/p/doc-1/b/t-4",
            documentTitle = "Work",
            status = "due",
            scheduleSummary = "Every day",
            rotationMode = "rotate",
            assigneeName = "alice",
            assigneePool = listOf("alice"),
            assigneePoolCount = 1
        )
        assertEquals(WidgetTaskVisualState.DUE_NOW, classifyTaskVisualState(fixedSingle, nowMs))
        assertEquals("Due now", formatTaskStatusBadge(fixedSingle, WidgetTaskVisualState.DUE_NOW, false, nowMs))
        assertEquals("alice · Fixed · Work", formatTaskMetaLine(fixedSingle, WidgetTaskVisualState.DUE_NOW))
    }

    @Test
    fun formatsRecurringReminderBodyCleanly() {
        assertEquals("Task Reminder", RecurringCheckWorker.RECURRING_REMINDER_TITLE)
        assertEquals("Cleaning task is due", RecurringCheckWorker.formatRecurringDueBody("Cleaning"))
        assertEquals("Water plants task is due", RecurringCheckWorker.formatRecurringDueBody("Water plants"))
        assertEquals("Legacy task is due", RecurringCheckWorker.formatRecurringDueBody("Legacy task"))
        assertEquals("Recurring task is due", RecurringCheckWorker.formatRecurringDueBody("   "))
    }

    @Test
    fun diskWritesIncrementRevisionFlowForLiveGlanceRecomposition() {
        val dir = Files.createTempDirectory("planrs-widget-rev-test").toFile()
        try {
            val file = File(dir, "widget_snapshot.json")
            val before = WidgetSnapshotStore.revisionFlow.value
            val snap = WidgetSnapshot(
                serverOrigin = "https://notes.example.com",
                updatedAtMs = 1_000L,
                unreadCount = 0,
                dueTasks = emptyList(),
                pinnedPages = emptyList(),
                recentNotifications = emptyList()
            )
            WidgetSnapshotStore.saveRawJsonToFile(file, WidgetSnapshotStore.serialize(snap))
            val afterSave = WidgetSnapshotStore.revisionFlow.value
            assertTrue(afterSave > before)

            val opsFile = File(dir, "widget_pending_ops.json")
            WidgetSnapshotStore.savePendingOpsToFile(opsFile, emptyList())
            assertTrue(WidgetSnapshotStore.revisionFlow.value > afterSave)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun syncingStateRoundTripsAndExpiresAfterStaleTimeout() {
        val startedAt = 10_000L
        val snap = WidgetSnapshot(
            serverOrigin = "https://notes.example.com",
            updatedAtMs = startedAt,
            unreadCount = 0,
            dueTasks = emptyList(),
            pinnedPages = emptyList(),
            recentNotifications = emptyList(),
            isSyncing = true,
            syncingAtMs = startedAt
        )
        val parsed = WidgetSnapshotStore.parseJson(WidgetSnapshotStore.serialize(snap))
        assertEquals(snap, parsed)

        val stillSyncing = WidgetSnapshotStore.applyPendingOverlays(snap, emptyList(), startedAt + 5_000L)
        assertTrue(stillSyncing.isSyncing)

        val expired = WidgetSnapshotStore.applyPendingOverlays(
            snap,
            emptyList(),
            startedAt + WidgetSnapshotStore.STALE_SYNCING_MS
        )
        assertFalse(expired.isSyncing)
        assertEquals(0L, expired.syncingAtMs)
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
