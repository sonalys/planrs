type Control = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement

function isControl(target: EventTarget | null): target is Control {
  return (
    target instanceof HTMLInputElement ||
    target instanceof HTMLSelectElement ||
    target instanceof HTMLTextAreaElement
  )
}

function constraintMessage(control: Control): string {
  const validity = control.validity
  const label = control.dataset.label ?? control.name
  if (validity.valueMissing) {
    return control instanceof HTMLSelectElement
      ? `Choose ${label}.`
      : `Enter ${label}.`
  }
  if (validity.badInput) return `Enter a number for ${label}.`
  if (validity.typeMismatch) {
    return `Enter a web address for ${label}, starting with https:// or http://.`
  }
  if (validity.patternMismatch) {
    return control.dataset.hint ?? `${label} is not in the form it needs.`
  }
  if (validity.tooLong)
    return `Use at most ${control.getAttribute('maxlength')} characters for ${label}.`
  if (validity.rangeUnderflow || validity.rangeOverflow) {
    const min = control.getAttribute('min')
    const max = control.getAttribute('max')
    if (min !== null && max !== null)
      return `Enter a number from ${min} to ${max} for ${label}.`
    if (min !== null) return `Enter ${min} or more for ${label}.`
    return `Enter ${max} or less for ${label}.`
  }
  if (validity.stepMismatch) return `Enter a whole number for ${label}.`
  return control.validationMessage || `Check ${label}.`
}

const ANNOUNCE_DELAY_MS = 500

export class FieldErrors {
  shown = $state<Record<string, string>>({})
  announcement = $state('')

  #edited = new WeakSet<Element>()
  #timer: ReturnType<typeof setTimeout> | null = null

  #show(control: Control, announce: boolean): void {
    const message = constraintMessage(control)
    const fresh = this.shown[control.name] === undefined
    this.shown[control.name] = message
    if (!announce || !fresh) return
    if (this.#timer !== null) clearTimeout(this.#timer)
    this.announcement = ''
    this.#timer = setTimeout(() => {
      this.#timer = null
      this.announcement = message
    }, ANNOUNCE_DELAY_MS)
  }

  #hide(control: Control): void {
    if (this.shown[control.name] === undefined) return
    delete this.shown[control.name]
    this.announcement = ''
  }

  #update(control: Control, announce: boolean): void {
    if (control.validity.valid) this.#hide(control)
    else this.#show(control, announce)
  }

  attach = (form: HTMLFormElement): (() => void) => {
    const onInput = (event: Event) => {
      if (!isControl(event.target)) return
      this.#edited.add(event.target)
      if (this.shown[event.target.name] !== undefined)
        this.#update(event.target, false)
    }
    const onChange = (event: Event) => {
      if (!isControl(event.target)) return
      this.#edited.add(event.target)
      const target = event.target
      if (target instanceof HTMLSelectElement || target.type === 'checkbox') {
        this.#update(target, true)
      }
    }
    const onBlur = (event: Event) => {
      if (isControl(event.target) && this.#edited.has(event.target)) {
        this.#update(event.target, true)
      }
    }
    const onInvalid = (event: Event) => {
      if (isControl(event.target)) this.#show(event.target, false)
    }
    form.addEventListener('input', onInput)
    form.addEventListener('change', onChange)
    form.addEventListener('blur', onBlur, true)
    form.addEventListener('invalid', onInvalid, true)
    return () => {
      form.removeEventListener('input', onInput)
      form.removeEventListener('change', onChange)
      form.removeEventListener('blur', onBlur, true)
      form.removeEventListener('invalid', onInvalid, true)
      if (this.#timer !== null) clearTimeout(this.#timer)
    }
  }

  check(form: HTMLFormElement): boolean {
    if (form.checkValidity()) return true
    const first = [...form.elements].find(
      (element): element is Control =>
        isControl(element) && !element.validity.valid,
    )
    first?.focus()
    return false
  }

  clear(): void {
    this.shown = {}
    this.announcement = ''
  }
}
