/**
 * Whether this Enter confirms an input method's conversion instead of asking
 * to submit. Safari reports the confirming key after composition has ended,
 * so `isComposing` alone misses it; such a key still carries code 229.
 */
export function isImeEnter(event: KeyboardEvent): boolean {
  return event.isComposing || event.keyCode === 229
}
