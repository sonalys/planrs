import { tick } from 'svelte'

/**
 * Moves focus to the first field the last submit marked invalid, once the
 * validation result has rendered.
 */
export async function focusFirstInvalidField(
  form: HTMLFormElement,
): Promise<void> {
  await tick()
  form.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus()
}
