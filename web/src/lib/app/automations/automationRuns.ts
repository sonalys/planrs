import { onAutomationRuns } from '@/lib/api/automationReports'
import {
  describeRun,
  parseAutomationRuns,
} from '@/lib/models/automations/automations'
import { showError, showNotice } from '@/lib/app/core/notices.svelte'
import { recordOfflineAutomationNotifications } from '@/lib/app/workspace/notifications.svelte'

export function announceAutomationRuns(
  documentId: string,
  json: string | undefined,
): void {
  if (!json) return
  for (const run of parseAutomationRuns(json)) {
    if (run.result === 'rules' && run.notifications?.length) {
      recordOfflineAutomationNotifications(
        documentId,
        run.name,
        run.notifications,
      )
    }
    const message = describeRun(run)
    if (!message) continue
    if (run.result === 'failed') showError(message)
    else showNotice(message)
  }
}
onAutomationRuns(announceAutomationRuns)
