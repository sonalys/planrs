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
                        isCompleting = true
                    )
                ),
                pinnedPages = listOf(
                    WidgetPinnedPage("doc-2", "Roadmap", "🗺️", "/#/p/doc-2")
                ),
                recentNotifications = listOf(
                    WidgetNotification("n-1", "Mention", "Check Q4 notes", "/#/notifications")
                )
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
    fun optimisticCompletionAndRescheduleSortsTasksByDueTime() {
        val snapshot = WidgetSnapshot(
            serverOrigin = "https://notes.example.com",
            updatedAtMs = 1_000_000L,
            unreadCount = 0,
            dueTasks = listOf(
                WidgetDueTask("doc-1", "task-1", "Water plants", 2_000_000L, "/#/p/doc-1/b/task-1", "count:1@2000000", "d1"),
                WidgetDueTask("doc-1", "task-2", "Feed cat", 3_000_000L, "/#/p/doc-1/b/task-2", "count:1@3000000", "d2")
            ),
            pinnedPages = emptyList(),
            recentNotifications = emptyList()
        )

        val optimistic = WidgetSnapshotStore.markTaskCompleting(snapshot, "doc-1", "task-1", true)
        assertTrue(optimistic.dueTasks[0].isCompleting)
        assertFalse(optimistic.dueTasks[1].isCompleting)

        val completed = WidgetSnapshotStore.applyTaskCompletion(
            snapshot = optimistic,
            docId = "doc-1",
            taskId = "task-1",
            nextDueAtMs = 5_000_000L,
            nextOccurrenceKey = "count:2@5000000",
            nextDedupKey = "d1-next",
            title = "Water plants",
            nowMs = 2_050_000L
        )
        assertEquals(2_050_000L, completed.updatedAtMs)
        assertEquals(listOf("task-2", "task-1"), completed.dueTasks.map { it.taskId })
        assertFalse(completed.dueTasks[1].isCompleting)
        assertEquals(5_000_000L, completed.dueTasks[1].dueAtMs)
        assertEquals("count:2@5000000", completed.dueTasks[1].occurrenceKey)

        val removed = WidgetSnapshotStore.applyTaskCompletion(
            snapshot = completed,
            docId = "doc-1",
            taskId = "task-2",
            nextDueAtMs = null,
            nextOccurrenceKey = null,
            nextDedupKey = null,
            title = null,
            nowMs = 3_050_000L
        )
        assertEquals(listOf("task-1"), removed.dueTasks.map { it.taskId })
    }

    @Test
    fun refreshScheduleCapsAtThirtyMinutesAndFiresOnDeadlineArrival() {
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
