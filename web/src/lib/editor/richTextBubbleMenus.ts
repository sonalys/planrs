export interface RichTextBubbleMenuController {
  hide: () => void
}

const controllers = new Set<RichTextBubbleMenuController>()

export function registerRichTextBubbleMenu(
  controller: RichTextBubbleMenuController,
): () => void {
  controllers.add(controller)
  return () => {
    controllers.delete(controller)
  }
}

export function showExclusiveRichTextBubbleMenu(
  controller: RichTextBubbleMenuController,
): void {
  for (const other of controllers) {
    if (other !== controller) other.hide()
  }
}
