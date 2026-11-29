/**
 * A page may render many rich text editors, each with its own floating
 * formatting toolbar. The toolbar is appended to `document.body`, so the
 * editor that lost focus cannot rely on its own blur handling to remove a
 * stale toolbar: the body parent makes the bubble menu extension treat any
 * newly focused element as "inside the menu". This registry guarantees the
 * page shows at most one formatting toolbar at a time.
 */
export interface RichTextBubbleMenuController {
  hide: () => void
}

const controllers = new Set<RichTextBubbleMenuController>()

/** Register an editor toolbar. Returns a function that unregisters it. */
export function registerRichTextBubbleMenu(
  controller: RichTextBubbleMenuController,
): () => void {
  controllers.add(controller)
  return () => {
    controllers.delete(controller)
  }
}

/** Hide every toolbar except `controller` before it becomes visible. */
export function showExclusiveRichTextBubbleMenu(
  controller: RichTextBubbleMenuController,
): void {
  for (const other of controllers) {
    if (other !== controller) other.hide()
  }
}
