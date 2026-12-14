import { isTextEntryTarget } from '@/lib/navigation/focusNavigation'
import { selectAllScope, selectAllWithin } from '@/lib/collab/textSelection'

export function applySelectAllScope(
  scope: ReturnType<typeof selectAllScope>,
): void {
  if (!scope) return
  if (scope.editor) {
    scope.editor.focus()
    scope.editor.dispatchEvent(
      new Event('planrs-select-all', { bubbles: true }),
    )
    return
  }
  selectAllWithin(scope.rangeRoot)
}

export function handleTextSelectAll(event: KeyboardEvent): void {
  if (!(event.metaKey || event.ctrlKey)) return
  if (event.altKey || event.shiftKey) return
  if (event.key.toLowerCase() !== 'a') return
  const target = event.target
  if (!(target instanceof Element)) return
  if (isTextEntryTarget(target)) return
  const scope = selectAllScope(target)
  if (!scope) return
  event.preventDefault()
  applySelectAllScope(scope)
}
