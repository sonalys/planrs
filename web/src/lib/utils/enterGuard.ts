export function isEnterKey(event: KeyboardEvent): boolean {
  return (
    event.key === 'Enter' ||
    event.key === '\r' ||
    event.code === 'Enter' ||
    event.code === 'NumpadEnter' ||
    event.keyCode === 13 ||
    event.charCode === 13
  )
}

let activeCleanup: (() => void) | null = null

export function suppressNextEnterChar(): void {
  if (typeof window === 'undefined') return
  activeCleanup?.()
  let done = false
  const cleanup = () => {
    if (done) return
    done = true
    if (activeCleanup === cleanup) activeCleanup = null
    clearTimeout(timer)
    window.removeEventListener('keypress', onKeypress, true)
    window.removeEventListener('beforeinput', onBeforeInput, true)
    window.removeEventListener('keyup', onKeyup, true)
    window.removeEventListener('keydown', onKeydown, true)
  }
  const onKeypress = (event: KeyboardEvent) => {
    if (!isEnterKey(event)) return
    event.preventDefault()
    event.stopImmediatePropagation()
  }
  const onBeforeInput = (event: InputEvent) => {
    if (
      event.inputType !== 'insertParagraph' &&
      event.inputType !== 'insertLineBreak'
    ) {
      return
    }
    event.preventDefault()
    event.stopImmediatePropagation()
    cleanup()
  }
  const onKeyup = (event: KeyboardEvent) => {
    if (isEnterKey(event)) cleanup()
  }
  const onKeydown = (event: KeyboardEvent) => {
    if (!isEnterKey(event)) cleanup()
  }
  const timer = setTimeout(cleanup, 120)
  activeCleanup = cleanup
  window.addEventListener('keypress', onKeypress, true)
  window.addEventListener('beforeinput', onBeforeInput, true)
  window.addEventListener('keyup', onKeyup, true)
  window.addEventListener('keydown', onKeydown, true)
}
