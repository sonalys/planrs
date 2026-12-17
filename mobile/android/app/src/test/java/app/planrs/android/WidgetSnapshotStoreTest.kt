package app.planrs.android.widget

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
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
                    WidgetDueTask("doc-1", "task-1", "Weekly review", 1_797_523_600_000L, "/#/p/doc-1")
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
}
