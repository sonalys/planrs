import { onAutomationRuns } from '@/lib/api/automationReports'
import {
  describeRun,
  parseAutomationRuns,
} from '@/lib/models/automations/automations'
import { showError, showNotice } from '@/lib/app/core/notices.svelte'

export function announceAutomationRuns(json: string | undefined): void {
  if (!json) return
  for (const run of parseAutomationRuns(json)) {
    const message = describeRun(run)
    if (!message) continue
    if (run.result === 'failed') showError(message)
    else showNotice(message)
  }
}
onAutomationRuns(announceAutomationRuns)
