package app.planrs.android.push

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class NotificationActionTest {
    @Test
    fun extractsOccurrenceKeyFromModernAndLegacyRecurringTags() {
        assertEquals(
            "count:1@1797523600000",
            NotificationHelper.extractRecurringOccurrenceKey(
                "recurring:doc-1:task-1:count:1@1797523600000"
            )
        )
        assertEquals(
            "count:4@99999",
            NotificationHelper.extractRecurringOccurrenceKey(
                "recurring:doc-1:Task due: Check :count:foo:count:4@99999"
            )
        )
        assertNull(NotificationHelper.extractRecurringOccurrenceKey("mention:doc-1:blk-1"))
        assertNull(NotificationHelper.extractRecurringOccurrenceKey("recurring:doc-1:task-1:count:abc@123"))
        assertNull(NotificationHelper.extractRecurringOccurrenceKey("recurring:doc-1:task-1:count:1@"))
        assertNull(NotificationHelper.extractRecurringOccurrenceKey(null))

        assertEquals(
            "count:9@555",
            NotificationHelper.resolveOccurrenceKey("count:9@555", "recurring:doc-1:task-1:count:1@111")
        )
        assertEquals(
            "count:1@111",
            NotificationHelper.resolveOccurrenceKey(null, "recurring:doc-1:task-1:count:1@111")
        )
    }

    @Test
    fun enablesQuickActionsOnlyForTaskReminderNotifications() {
        assertTrue(NotificationHelper.shouldShowTaskReminderActions("recurring_task_due"))
        assertFalse(NotificationHelper.shouldShowTaskReminderActions("mention"))
        assertFalse(NotificationHelper.shouldShowTaskReminderActions("comment_reply"))
        assertFalse(NotificationHelper.shouldShowTaskReminderActions("automation"))
        assertFalse(NotificationHelper.shouldShowTaskReminderActions("test"))
        assertFalse(NotificationHelper.shouldShowTaskReminderActions(null))

        assertTrue(NotificationHelper.canShowCompleteAction("recurring_task_due", "doc-1", "task-1"))
        assertFalse(NotificationHelper.canShowCompleteAction("recurring_task_due", null, "task-1"))
        assertFalse(NotificationHelper.canShowCompleteAction("recurring_task_due", "doc-1", "  "))
        assertFalse(NotificationHelper.canShowCompleteAction("mention", "doc-1", "task-1"))
    }

    @Test
    fun buildsMarkReadPayloadAndParsesNotificationActionFields() {
        val payload = NotificationHelper.buildMarkReadPayload(
            id = "notif-1",
            tag = "recurring:doc-1:task-1:count:1@1000",
            kind = "recurring_task_due",
            title = "Task Reminder",
            body = "Water plants task is due",
            documentId = "doc-1",
            blockId = "task-1",
            createdAt = "2026-12-24T09:00:00Z"
        )
        assertEquals("notif-1", payload.getString("id"))
        assertEquals("recurring:doc-1:task-1:count:1@1000", payload.getString("dedup_key"))
        assertEquals("recurring_task_due", payload.getString("kind"))
        assertEquals("Task Reminder", payload.getString("title"))
        assertEquals("Water plants task is due", payload.getString("body"))
        assertEquals("doc-1", payload.getString("document_id"))
        assertEquals("task-1", payload.getString("block_id"))
        assertEquals("2026-12-24T09:00:00Z", payload.getString("created_at"))

        val completeReq = NotificationActionReceiver.parseActionFields(
            action = NotificationActionReceiver.ACTION_COMPLETE_TASK,
            id = "notif-1",
            tag = "recurring:doc-1:task-1:count:2@2000",
            kind = "recurring_task_due",
            title = "Task Reminder",
            body = "Water plants task is due",
            documentId = "doc-1",
            blockId = "task-1",
            occurrenceKey = null,
            createdAt = null
        )
        assertNotNull(completeReq)
        assertEquals(NotificationActionReceiver.ACTION_COMPLETE_TASK, completeReq!!.action)
        assertEquals("count:2@2000", completeReq.occurrenceKey)
        assertEquals("doc-1", completeReq.documentId)
        assertEquals("task-1", completeReq.blockId)

        val dismissReq = NotificationActionReceiver.parseActionFields(
            action = NotificationActionReceiver.ACTION_DISMISS_NOTIFICATION,
            id = null,
            tag = "recurring:doc-1:task-1:count:2@2000",
            kind = "recurring_task_due",
            title = "Task Reminder",
            body = "Water plants task is due",
            documentId = "doc-1",
            blockId = "task-1",
            occurrenceKey = null,
            createdAt = "2026-12-24T09:00:00Z"
        )
        assertNotNull(dismissReq)
        assertEquals(NotificationActionReceiver.ACTION_DISMISS_NOTIFICATION, dismissReq!!.action)
        assertNull(dismissReq.id)
        assertEquals("recurring:doc-1:task-1:count:2@2000", dismissReq.tag)

        assertNull(
            NotificationActionReceiver.parseActionFields(
                action = "app.planrs.android.UNKNOWN",
                id = "notif-1",
                tag = "tag-1",
                kind = "recurring_task_due",
                title = null,
                body = null,
                documentId = "doc-1",
                blockId = "task-1",
                occurrenceKey = null,
                createdAt = null
            )
        )
        assertNull(
            NotificationActionReceiver.parseActionFields(
                action = NotificationActionReceiver.ACTION_DISMISS_NOTIFICATION,
                id = null,
                tag = "  ",
                kind = "recurring_task_due",
                title = null,
                body = null,
                documentId = null,
                blockId = null,
                occurrenceKey = null,
                createdAt = null
            )
        )
    }

    @Test
    fun roundTripsAndDeduplicatesPendingNotificationReads() {
        val first = PendingNotificationRead(
            id = "notif-1",
            dedupKey = "recurring:doc-1:task-1:count:1@1000",
            kind = "recurring_task_due",
            title = "Task Reminder",
            body = "Water plants task is due",
            documentId = "doc-1",
            blockId = "task-1",
            createdAt = "2026-12-24T09:00:00Z",
            createdAtMs = 1_798_000_000_000L
        )
        val duplicateWithMeta = first.copy(createdAtMs = 1_798_000_005_000L)
        val second = PendingNotificationRead(
            id = "",
            dedupKey = "recurring:doc-2:task-2:count:1@2000",
            kind = "recurring_task_due",
            title = "Task Reminder",
            body = "Feed cat task is due",
            documentId = "doc-2",
            blockId = "task-2",
            createdAt = "",
            createdAtMs = 1_798_000_010_000L
        )

        val list1 = PlanrsPushStore.upsertPendingRead(emptyList(), first)
        val list2 = PlanrsPushStore.upsertPendingRead(list1, duplicateWithMeta)
        val list3 = PlanrsPushStore.upsertPendingRead(list2, second)
        assertEquals(2, list3.size)
        assertEquals(1_798_000_005_000L, list3[0].createdAtMs)

        val serialized = PlanrsPushStore.serializePendingReads(list3)
        val parsed = PlanrsPushStore.parsePendingReads(serialized)
        assertEquals(list3, parsed)
        assertTrue(PlanrsPushStore.parsePendingReads("not-json").isEmpty())
    }
}
