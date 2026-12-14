export function isImeEnter(event: KeyboardEvent): boolean {
  return event.isComposing || event.keyCode === 229
}

export function altArrowMovesByWord(): boolean {
  const data = (
    navigator as Navigator & { userAgentData?: { platform?: string } }
  ).userAgentData
  return /mac|iphone|ipad|ipod/i.test(
    data?.platform ?? navigator.platform ?? '',
  )
}
