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
        assertEquals("Next: bob · Every week", formatTaskScheduleLine(heldTask, WidgetTaskVisualState.PENDING_COMPLETE, false, nowMs))
        assertEquals("Pooled · Home Chores", formatTaskMetaLine(heldTask, WidgetTaskVisualState.PENDING_COMPLETE))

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
            "Next: bob · Pooled · Home",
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
            "Pooled · Ops",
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
        assertEquals("", formatTaskStatusBadge(doneUnassigned, WidgetTaskVisualState.DONE, false, nowMs))
        assertEquals(
            "Anyone · Home",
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
        assertEquals("Work", formatTaskMetaLine(fixedSingle, WidgetTaskVisualState.DUE_NOW))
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

    @Test
    fun parsesAndRoundTripsAppThemeJsonWithFallbacks() {
        val dir = Files.createTempDirectory("planrs-widget-theme-test").toFile()
        try {
            val file = File(dir, "widget_app_theme.json")
            val json = """
                {
                  "name": "Nordic",
                  "preference": "dark",
                  "lockedScheme": "dark",
                  "light": {
                    "surface": "#f4f6fb",
                    "rowSurface": "#eceff4",
                    "text": "#2e3440",
                    "muted": "#4c566a",
                    "border": "#d8dee9",
                    "accent": "#5e81ac",
                    "accentBg": "#e5ecf5",
                    "good": "#2f7d4d",
                    "goodBg": "#e3f2e8",
                    "warn": "#a06d12",
                    "warnBg": "#fbf1dc",
                    "bad": "#bf616a",
                    "badBg": "#f9e5e7"
                  },
                  "dark": {
                    "surface": "#2e3440",
                    "rowSurface": "#3b4252",
                    "text": "#eceff4",
                    "muted": "#d8dee9",
                    "border": "#4c566a",
                    "accent": "#88c0d0",
                    "accentBg": "#283944",
                    "good": "#a3be8c",
                    "goodBg": "#263628",
                    "warn": "#ebcb8b",
                    "warnBg": "#3c3424",
                    "bad": "#bf616a",
                    "badBg": "#3d2327"
                  }
                }
            """.trimIndent()

            val revBefore = WidgetSnapshotStore.revisionFlow.value
            WidgetThemeStore.saveAppThemeJsonToFile(file, json)
            assertTrue(WidgetSnapshotStore.revisionFlow.value > revBefore)

            val loaded = WidgetThemeStore.readAppThemeFromFile(file)
            assertNotNull(loaded)
            assertEquals("Nordic", loaded!!.name)
            assertEquals("dark", loaded.preference)
            assertEquals("dark", loaded.lockedScheme)
            assertEquals(0xFFF4F6FB.toInt(), loaded.light.surface)
            assertEquals(0xFF2E3440.toInt(), loaded.dark.surface)
            assertEquals(0xFF88C0D0.toInt(), loaded.dark.accent)

            assertEquals(0xFF112233.toInt(), WidgetThemeStore.parseHexColorArgb("#112233", 0))
            assertEquals(0x80112233.toInt(), WidgetThemeStore.parseHexColorArgb("#80112233", 0))
            assertEquals(0xFFABCDEF.toInt(), WidgetThemeStore.parseHexColorArgb("bad", 0xFFABCDEF.toInt()))
            assertEquals(0xFF808080.toInt(), WidgetThemeStore.blendArgb(0xFFFFFFFF.toInt(), 0xFF000000.toInt(), 0.5f))

            val partial = WidgetThemeStore.parseAppThemeJson("""{"name": "", "preference": "weird", "light": {"surface": "oops"}}""")
            assertNotNull(partial)
            assertEquals("Default", partial!!.name)
            assertEquals("system", partial.preference)
            assertNull(partial.lockedScheme)
            assertEquals(WidgetThemeStore.DEFAULT_APP_LIGHT.surface, partial.light.surface)
            assertEquals(WidgetThemeStore.DEFAULT_APP_DARK, partial.dark)

            assertNull(WidgetThemeStore.parseAppThemeJson("not-json"))
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun resolvesAllWidgetThemeAndAppearanceCombinations() {
        val customLight = WidgetThemeStore.DEFAULT_APP_LIGHT.copy(
            surface = 0xFFFAF0E6.toInt(),
            text = 0xFF1A1412.toInt(),
            accent = 0xFF8844CC.toInt()
        )
        val customDark = WidgetThemeStore.DEFAULT_APP_DARK.copy(
            surface = 0xFF121620.toInt(),
            text = 0xFFF2F5FA.toInt(),
            accent = 0xFFBB88FF.toInt()
        )
        val systemTheme = AppWidgetTheme(
            name = "Custom",
            preference = "system",
            lockedScheme = null,
            light = customLight,
            dark = customDark
        )

        val followSystem = WidgetThemeStore.resolveTheme(
            WidgetThemeConfig(followAppTheme = true, appearance = WidgetAppearance.SYSTEM),
            systemTheme
        )
        assertFalse(followSystem.useMaterialSurface)
        assertEquals(customLight.surface, followSystem.surface.day)
        assertEquals(customDark.surface, followSystem.surface.night)
        assertEquals(customLight.accent, followSystem.accent.day)
        assertEquals(customDark.accent, followSystem.accent.night)

        val darkLockedAppTheme = systemTheme.copy(lockedScheme = "dark")
        val followLockedDark = WidgetThemeStore.resolveTheme(
            WidgetThemeConfig(followAppTheme = true, appearance = WidgetAppearance.SYSTEM),
            darkLockedAppTheme
        )
        assertEquals(customDark.surface, followLockedDark.surface.day)
        assertEquals(customDark.surface, followLockedDark.surface.night)

        val followForcedLightOverridesDarkLock = WidgetThemeStore.resolveTheme(
            WidgetThemeConfig(followAppTheme = true, appearance = WidgetAppearance.LIGHT),
            darkLockedAppTheme
        )
        assertFalse(followForcedLightOverridesDarkLock.useMaterialSurface)
        assertEquals(customLight.surface, followForcedLightOverridesDarkLock.surface.day)
        assertEquals(customLight.surface, followForcedLightOverridesDarkLock.surface.night)

        val followForcedDark = WidgetThemeStore.resolveTheme(
            WidgetThemeConfig(followAppTheme = true, appearance = WidgetAppearance.DARK),
            systemTheme.copy(preference = "light")
        )
        assertFalse(followForcedDark.useMaterialSurface)
        assertEquals(customDark.surface, followForcedDark.surface.day)
        assertEquals(customDark.surface, followForcedDark.surface.night)

        val independentSystem = WidgetThemeStore.resolveTheme(
            WidgetThemeConfig(followAppTheme = false, appearance = WidgetAppearance.SYSTEM),
            darkLockedAppTheme
        )
        assertTrue(independentSystem.useMaterialSurface)
        assertEquals(WidgetThemeStore.STANDARD_LIGHT.surface, independentSystem.surface.day)
        assertEquals(WidgetThemeStore.STANDARD_DARK.surface, independentSystem.surface.night)

        val independentLight = WidgetThemeStore.resolveTheme(
            WidgetThemeConfig(followAppTheme = false, appearance = WidgetAppearance.LIGHT),
            darkLockedAppTheme
        )
        assertFalse(independentLight.useMaterialSurface)
        assertEquals(WidgetThemeStore.STANDARD_LIGHT.surface, independentLight.surface.day)
        assertEquals(WidgetThemeStore.STANDARD_LIGHT.surface, independentLight.surface.night)

        val independentDark = WidgetThemeStore.resolveTheme(
            WidgetThemeConfig(followAppTheme = false, appearance = WidgetAppearance.DARK),
            systemTheme
        )
        assertFalse(independentDark.useMaterialSurface)
        assertEquals(WidgetThemeStore.STANDARD_DARK.surface, independentDark.surface.day)
        assertEquals(WidgetThemeStore.STANDARD_DARK.surface, independentDark.surface.night)
    }

    @Test
    fun staleAppOrBackgroundSnapshotsDoNotRevertNewerWidgetCompletionsOrResurrectRotatedTasks() {
        val baseNow = 5_000_000L
        val taskA = WidgetDueTask(
            docId = "doc-a",
            taskId = "task-a",
            title = "Cleaning",
            dueAtMs = baseNow - 60_000L,
            url = "/#/p/doc-a/b/task-a",
            occurrenceKey = "count:1@4940000",
            status = "overdue",
            completedCount = 0L,
            syncedAtMs = baseNow - 10_000L
        )
        val taskB = WidgetDueTask(
            docId = "doc-b",
            taskId = "task-b",
            title = "Take out trash",
            dueAtMs = baseNow - 30_000L,
            url = "/#/p/doc-b/b/task-b",
            occurrenceKey = "count:1@4970000",
            status = "due",
            completedCount = 0L,
            rotatesToOther = true,
            syncedAtMs = baseNow - 10_000L
        )
        val initial = WidgetSnapshot(
            serverOrigin = "https://notes.example.com",
            updatedAtMs = baseNow - 10_000L,
            unreadCount = 2,
            dueTasks = listOf(taskA, taskB),
            pinnedPages = emptyList(),
            recentNotifications = emptyList(),
            dueTasksUpdatedAtMs = baseNow - 10_000L
        )

        val afterCompleteA = WidgetSnapshotStore.applyTaskCompletion(
            snapshot = initial,
            docId = "doc-a",
            taskId = "task-a",
            nextDueAtMs = baseNow + 3_600_000L,
            nextOccurrenceKey = "count:2@8600000",
            nextDedupKey = "d-a-2",
            title = "Cleaning",
            nowMs = baseNow,
            assignedToUser = true,
            nextStatus = "done",
            completedCount = 1L,
            completionId = "comp-a-1"
        )
        val afterRotateB = WidgetSnapshotStore.applyTaskCompletion(
            snapshot = afterCompleteA,
            docId = "doc-b",
            taskId = "task-b",
            nextDueAtMs = baseNow + 86_400_000L,
            nextOccurrenceKey = "count:2@91400000",
            nextDedupKey = "d-b-2",
            title = "Take out trash",
            nowMs = baseNow + 500L,
            assignedToUser = false,
            nextStatus = "done",
            completedCount = 1L,
            completionId = "comp-b-1"
        )
        assertEquals(listOf("task-a"), afterRotateB.dueTasks.map { it.taskId })
        assertEquals("done", afterRotateB.dueTasks[0].status)
        assertEquals(baseNow, afterRotateB.dueTasks[0].syncedAtMs)
        assertEquals(baseNow + 500L, afterRotateB.dismissedTasks["doc-b:task-b"])

        val roundTripped = WidgetSnapshotStore.parseJson(WidgetSnapshotStore.serialize(afterRotateB))
        assertEquals(afterRotateB, roundTripped)

        val staleAppMerge = WidgetSnapshotStore.mergeIncomingDueTasks(
            existing = afterRotateB,
            incomingTasks = listOf(taskA, taskB),
            incomingUpdatedAtMs = baseNow - 10_000L,
            preserveDueTasks = false,
            nowMs = baseNow + 1_500L
        )
        assertEquals(listOf("task-a"), staleAppMerge.tasks.map { it.taskId })
        assertEquals("done", staleAppMerge.tasks[0].status)
        assertEquals(1L, staleAppMerge.tasks[0].completedCount)

        val untimestampedStaleMerge = WidgetSnapshotStore.mergeIncomingDueTasks(
            existing = afterRotateB,
            incomingTasks = listOf(taskA.copy(syncedAtMs = 0L), taskB.copy(syncedAtMs = 0L)),
            incomingUpdatedAtMs = 0L,
            preserveDueTasks = false,
            nowMs = baseNow + 2_000L
        )
        assertEquals(listOf("task-a"), untimestampedStaleMerge.tasks.map { it.taskId })
        assertEquals("done", untimestampedStaleMerge.tasks[0].status)

        val outOfOrderBackgroundGet = WidgetSnapshotStore.mergeIncomingDueTasks(
            existing = afterRotateB,
            incomingTasks = listOf(
                taskA.copy(syncedAtMs = baseNow - 100L),
                taskB.copy(syncedAtMs = baseNow - 100L)
            ),
            incomingUpdatedAtMs = baseNow - 100L,
            preserveDueTasks = false,
            nowMs = baseNow + 2_500L
        )
        assertEquals(listOf("task-a"), outOfOrderBackgroundGet.tasks.map { it.taskId })
        assertEquals("done", outOfOrderBackgroundGet.tasks[0].status)

        val taskCNewFromApp = WidgetDueTask(
            docId = "doc-c",
            taskId = "task-c",
            title = "New task",
            dueAtMs = baseNow + 7_200_000L,
            url = "/#/p/doc-c/b/task-c",
            status = "upcoming",
            syncedAtMs = baseNow + 3_000L
        )
        val mixedAppMerge = WidgetSnapshotStore.mergeIncomingDueTasks(
            existing = afterRotateB,
            incomingTasks = listOf(taskA, taskB, taskCNewFromApp),
            incomingUpdatedAtMs = baseNow + 3_000L,
            preserveDueTasks = false,
            nowMs = baseNow + 3_000L
        )
        assertEquals(listOf("task-a", "task-c"), mixedAppMerge.tasks.map { it.taskId })
        assertEquals("done", mixedAppMerge.tasks[0].status)

        val fresherServerSync = WidgetSnapshotStore.mergeIncomingDueTasks(
            existing = afterRotateB,
            incomingTasks = listOf(
                taskA.copy(status = "due", completedCount = 0L, syncedAtMs = baseNow + 5_000L),
                taskB.copy(status = "upcoming", syncedAtMs = baseNow + 5_000L)
            ),
            incomingUpdatedAtMs = baseNow + 5_000L,
            preserveDueTasks = false,
            nowMs = baseNow + 5_000L
        )
        assertEquals(listOf("task-a", "task-b"), fresherServerSync.tasks.map { it.taskId })
        assertEquals("due", fresherServerSync.tasks[0].status)
        assertFalse(fresherServerSync.dismissedTasks.containsKey("doc-b:task-b"))
    }

    @Test
    fun acknowledgedPlanrsErrorParsingDistinguishesAuthFromProxyErrors() {
        val expiredBody = """{"planrs_error":true,"code":"SESSION_EXPIRED","error":"Session expired"}"""
        val unauthBody = """{"planrs_error":true,"code":"UNAUTHENTICATED","error":"Authentication required"}"""
        val forbiddenBody = """{"planrs_error":true,"code":"FORBIDDEN","error":"Write access required"}"""
        val proxyHtml = "<!doctype html><html><body>Proxy Login</body></html>"
        val foreignJson = """{"error":"unauthorized"}"""

        assertTrue(app.planrs.android.push.PlanrsApiError.isAcknowledgedUnauthenticated(401, expiredBody))
        assertTrue(app.planrs.android.push.PlanrsApiError.isAcknowledgedUnauthenticated(401, unauthBody))
        assertFalse(app.planrs.android.push.PlanrsApiError.isAcknowledgedUnauthenticated(401, proxyHtml))
        assertFalse(app.planrs.android.push.PlanrsApiError.isAcknowledgedUnauthenticated(401, foreignJson))
        assertFalse(app.planrs.android.push.PlanrsApiError.isAcknowledgedUnauthenticated(401, ""))
        assertFalse(app.planrs.android.push.PlanrsApiError.isAcknowledgedUnauthenticated(502, expiredBody))

        assertTrue(app.planrs.android.push.PlanrsApiError.isAcknowledgedClientRejection(403, forbiddenBody))
        assertFalse(app.planrs.android.push.PlanrsApiError.isAcknowledgedClientRejection(403, proxyHtml))
        assertFalse(app.planrs.android.push.PlanrsApiError.isAcknowledgedClientRejection(404, ""))
        assertFalse(app.planrs.android.push.PlanrsApiError.isAcknowledgedClientRejection(500, forbiddenBody))
    }

    @Test
    fun manualSyncingFlowTracksStateAndBumpsRevision() {
        val before = WidgetSnapshotStore.revisionFlow.value
        assertFalse(WidgetSnapshotStore.manualSyncingFlow.value)
        WidgetSnapshotStore.setManualSyncing(true)
        assertTrue(WidgetSnapshotStore.manualSyncingFlow.value)
        assertTrue(WidgetSnapshotStore.revisionFlow.value > before)
        val during = WidgetSnapshotStore.revisionFlow.value
        WidgetSnapshotStore.setManualSyncing(false)
        assertFalse(WidgetSnapshotStore.manualSyncingFlow.value)
        assertTrue(WidgetSnapshotStore.revisionFlow.value > during)
    }

    @Test
    fun offlineAppTaskRemovalDismissesTaskClearsOlderPendingOpAndBlocksStaleResurrection() {
        val baseNow = 6_000_000L
        val taskA = WidgetDueTask(
            docId = "doc-a",
            taskId = "task-a",
            title = "Take out trash",
            dueAtMs = baseNow - 30_000L,
            url = "/#/p/doc-a/b/task-a",
            status = "overdue",
            syncedAtMs = baseNow
        )
        val taskB = WidgetDueTask(
            docId = "doc-b",
            taskId = "task-b",
            title = "Water plants",
            dueAtMs = baseNow + 60_000L,
            url = "/#/p/doc-b/b/task-b",
            status = "upcoming",
            syncedAtMs = baseNow
        )
        val existing = WidgetSnapshot(
            serverOrigin = "https://notes.example.com",
            updatedAtMs = baseNow,
            unreadCount = 0,
            dueTasks = listOf(taskA, taskB),
            pinnedPages = emptyList(),
            recentNotifications = emptyList(),
            dueTasksUpdatedAtMs = baseNow
        )
        val pendingOps = listOf(
            PendingTaskOp(
                kind = PendingTaskOpKind.COMPLETE,
                docId = "doc-a",
                taskId = "task-a",
                title = "Take out trash",
                occurrenceKey = "count:1@5970000",
                dedupKey = "d-a",
                createdAtMs = baseNow + 1_000L
            )
        )

        val deleteAtMs = baseNow + 5_000L
        val mergedAfterDelete = WidgetSnapshotStore.mergeIncomingDueTasks(
            existing = existing,
            incomingTasks = listOf(taskB.copy(syncedAtMs = deleteAtMs)),
            incomingUpdatedAtMs = deleteAtMs,
            preserveDueTasks = false,
            nowMs = deleteAtMs
        )
        assertEquals(listOf("task-b"), mergedAfterDelete.tasks.map { it.taskId })
        assertEquals(deleteAtMs, mergedAfterDelete.dismissedTasks["doc-a:task-a"])

        val filteredPending = WidgetSnapshotStore.filterStalePendingOpsAfterAppMerge(
            pending = pendingOps,
            mergedTasks = mergedAfterDelete.tasks,
            incomingUpdatedAtMs = deleteAtMs,
            preserveDueTasks = false
        )
        assertTrue(filteredPending.isEmpty())

        val overlaidAfterDelete = WidgetSnapshotStore.applyPendingOverlays(
            snapshot = existing.copy(
                dueTasks = mergedAfterDelete.tasks,
                dueTasksUpdatedAtMs = mergedAfterDelete.dueTasksUpdatedAtMs,
                dismissedTasks = mergedAfterDelete.dismissedTasks
            ),
            pending = filteredPending,
            nowMs = deleteAtMs,
            previousTasks = existing.dueTasks
        )
        assertEquals(listOf("task-b"), overlaidAfterDelete.dueTasks.map { it.taskId })

        val staleResurrectionAttempt = WidgetSnapshotStore.mergeIncomingDueTasks(
            existing = overlaidAfterDelete,
            incomingTasks = listOf(taskA.copy(syncedAtMs = baseNow + 2_000L), taskB.copy(syncedAtMs = deleteAtMs)),
            incomingUpdatedAtMs = baseNow + 2_000L,
            preserveDueTasks = false,
            nowMs = deleteAtMs + 1_000L
        )
        assertEquals(listOf("task-b"), staleResurrectionAttempt.tasks.map { it.taskId })

        val keptPendingWhenIncomingOlderThanOp = WidgetSnapshotStore.filterStalePendingOpsAfterAppMerge(
            pending = pendingOps,
            mergedTasks = listOf(taskB),
            incomingUpdatedAtMs = baseNow + 500L,
            preserveDueTasks = false
        )
        assertEquals(pendingOps, keptPendingWhenIncomingOlderThanOp)

        val keptPendingWhenPreservingDueTasks = WidgetSnapshotStore.filterStalePendingOpsAfterAppMerge(
            pending = pendingOps,
            mergedTasks = emptyList(),
            incomingUpdatedAtMs = deleteAtMs,
            preserveDueTasks = true
        )
        assertEquals(pendingOps, keptPendingWhenPreservingDueTasks)

        val restoredLater = WidgetSnapshotStore.mergeIncomingDueTasks(
            existing = overlaidAfterDelete,
            incomingTasks = listOf(
                taskA.copy(syncedAtMs = deleteAtMs + 2_000L),
                taskB.copy(syncedAtMs = deleteAtMs + 2_000L)
            ),
            incomingUpdatedAtMs = deleteAtMs + 2_000L,
            preserveDueTasks = false,
            nowMs = deleteAtMs + 2_000L
        )
        assertEquals(listOf("task-a", "task-b"), restoredLater.tasks.map { it.taskId })
        assertFalse(restoredLater.dismissedTasks.containsKey("doc-a:task-a"))
    }

    @Test
    fun clampsWidgetCornerRadiusBoundsAndDefaults() {
        assertEquals(WidgetThemeStore.DEFAULT_CORNER_RADIUS_DP, WidgetThemeConfig().cornerRadiusDp)
        assertEquals(0, WidgetThemeStore.clampCornerRadiusDp(-10))
        assertEquals(0, WidgetThemeStore.clampCornerRadiusDp(0))
        assertEquals(16, WidgetThemeStore.clampCornerRadiusDp(16))
        assertEquals(32, WidgetThemeStore.clampCornerRadiusDp(32))
        assertEquals(32, WidgetThemeStore.clampCornerRadiusDp(64))
    }

    @Test
    fun tasksWidgetNeverFallsBackToCheckboxlessNotificationRowsWhenTasksAreEmpty() {
        val nowMs = 1_797_580_000_000L
        assertEquals(
            TasksWidgetBodyMode.LOADING_OR_SIGN_IN,
            resolveTasksWidgetBodyMode(null, nowMs)
        )

        val notificationsOnly = WidgetSnapshot(
            serverOrigin = "https://notes.example.com",
            updatedAtMs = nowMs,
            unreadCount = 1,
            dueTasks = emptyList(),
            pinnedPages = emptyList(),
            recentNotifications = listOf(
                WidgetNotification(
                    id = "notif-1",
                    title = "Task Reminder",
                    body = "Cleaning task is due",
                    url = "/#/p/doc-1/b/task-1"
                )
            )
        )
        assertEquals(
            TasksWidgetBodyMode.EMPTY,
            resolveTasksWidgetBodyMode(notificationsOnly, nowMs)
        )

        val withTask = notificationsOnly.copy(
            dueTasks = listOf(
                WidgetDueTask(
                    docId = "doc-1",
                    taskId = "task-1",
                    title = "Cleaning",
                    dueAtMs = nowMs - 60_000L,
                    url = "/#/p/doc-1/b/task-1",
                    status = "overdue"
                )
            )
        )
        assertEquals(
            TasksWidgetBodyMode.TASKS,
            resolveTasksWidgetBodyMode(withTask, nowMs)
        )
    }

    @Test
    fun widgetNeverShowsCurrentAssigneeAsNextOnMultiTurnOrStaleSnapshots() {
        val nowMs = 1_797_590_000_000L
        val multiTurnFirst = WidgetDueTask(
            docId = "doc-1",
            taskId = "task-multi",
            title = "Clean kitchen",
            dueAtMs = nowMs - 5L * 60_000L,
            url = "/#/p/doc-1/b/task-multi",
            documentTitle = "Home",
            status = "overdue",
            scheduleSummary = "Every day",
            scheduleMode = "fixed",
            rotationMode = "rotate",
            assigneeName = "alice",
            nextAssigneeName = "alice",
            rotatesToOther = false,
            assigneePool = listOf("alice", "bob"),
            assigneePoolCount = 2
        )
        assertEquals("", formatNextAssigneeForWidget(multiTurnFirst))
        assertEquals("Pooled · Home", formatTaskMetaLine(multiTurnFirst, WidgetTaskVisualState.OVERDUE))
        assertEquals("Pooled · Home", formatTaskMetaLine(multiTurnFirst, WidgetTaskVisualState.UPCOMING))
        assertEquals("Pooled · Home", formatTaskMetaLine(multiTurnFirst, WidgetTaskVisualState.DONE))
        val pendingSameUser = formatTaskScheduleLine(
            multiTurnFirst.copy(dueAtMs = nowMs + 3_600_000L, pendingAction = PendingTaskOpKind.COMPLETE),
            WidgetTaskVisualState.PENDING_COMPLETE,
            false,
            nowMs
        )
        assertFalse(pendingSameUser.contains("Next: alice"))

        val inconsistentFlag = multiTurnFirst.copy(
            nextAssigneeName = "Alice",
            rotatesToOther = true
        )
        assertEquals("", formatNextAssigneeForWidget(inconsistentFlag))
        assertEquals("Pooled · Home", formatTaskMetaLine(inconsistentFlag, WidgetTaskVisualState.OVERDUE))
        val pendingInconsistent = formatTaskScheduleLine(
            inconsistentFlag.copy(pendingAction = PendingTaskOpKind.COMPLETE),
            WidgetTaskVisualState.PENDING_COMPLETE,
            false,
            nowMs
        )
        assertEquals("Next: other · Every day", pendingInconsistent)

        val multiTurnSecond = multiTurnFirst.copy(
            nextAssigneeName = "bob",
            rotatesToOther = true
        )
        assertEquals("bob", formatNextAssigneeForWidget(multiTurnSecond))
        assertEquals("Next: bob · Pooled · Home", formatTaskMetaLine(multiTurnSecond, WidgetTaskVisualState.OVERDUE))

        val snap = WidgetSnapshot(
            serverOrigin = "https://notes.example.com",
            updatedAtMs = nowMs,
            unreadCount = 0,
            dueTasks = listOf(multiTurnSecond.copy(status = "done", completedCount = 1L, lastCompletionId = "c-1", dueAtMs = nowMs + 86_400_000L)),
            pinnedPages = emptyList(),
            recentNotifications = emptyList()
        )
        val undoneBackToFirstTurn = WidgetSnapshotStore.applyTaskUndo(
            snapshot = snap,
            docId = "doc-1",
            taskId = "task-multi",
            nextDueAtMs = nowMs - 5L * 60_000L,
            nextOccurrenceKey = "count:1@1797589700000",
            nextDedupKey = "d-1",
            title = "Clean kitchen",
            nowMs = nowMs + 1_000L,
            assignedToUser = true,
            nextStatus = "overdue",
            completedCount = 0L,
            lastCompletionId = "",
            assigneeName = "alice",
            nextAssigneeName = "",
            rotatesToOther = false,
            assigneePool = listOf("alice", "bob"),
            assigneePoolCount = 2
        )
        val reverted = undoneBackToFirstTurn.dueTasks.single()
        assertEquals("", reverted.nextAssigneeName)
        assertFalse(reverted.rotatesToOther)
        assertEquals("Pooled · Home", formatTaskMetaLine(reverted, WidgetTaskVisualState.OVERDUE))
    }
}
