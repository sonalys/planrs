/**
 * Whether this Enter confirms an input method's conversion instead of asking
 * to submit. Safari reports the confirming key after composition has ended,
 * so `isComposing` alone misses it; such a key still carries code 229.
 */
export function isImeEnter(event: KeyboardEvent): boolean {
  return event.isComposing || event.keyCode === 229
}

/**
 * Whether Alt (Option) with a horizontal arrow moves the caret by a word in a
 * text field, as it does on Apple systems. A shortcut on those keys has to
 * leave the caret its word movement there.
 */
export function altArrowMovesByWord(): boolean {
  const data = (navigator as Navigator & { userAgentData?: { platform?: string } })
    .userAgentData
  return /mac|iphone|ipad|ipod/i.test(data?.platform ?? navigator.platform ?? '')
}
