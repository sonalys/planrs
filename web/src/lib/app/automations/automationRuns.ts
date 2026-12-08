import { onAutomationRuns } from '@/lib/api/automationReports'
import { describeRun, parseAutomationRuns } from '@/lib/models/automations/automations'
import { showError, showNotice } from '@/lib/app/core/notices.svelte'

/**
 * FR-AUTO-015, FR-AUTO-034: tells the member what the automations their
 * change ran did: what each changed, or why it failed. A run whose
 * conditions did not hold, or that changed nothing, says nothing.
 */
export function announceAutomationRuns(json: string | undefined): void {
  if (!json) return
  for (const run of parseAutomationRuns(json)) {
    const message = describeRun(run)
    if (!message) continue
    if (run.result === 'failed') showError(message)
    else showNotice(message)
  }
}

// The writers of documents other than the open page report through the api
// layer (`withDocumentSocket`, replicas).
onAutomationRuns(announceAutomationRuns)
