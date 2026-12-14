import { tick } from 'svelte'

export async function focusFirstInvalidField(
  form: HTMLFormElement,
): Promise<void> {
  await tick()
  form.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus()
}
