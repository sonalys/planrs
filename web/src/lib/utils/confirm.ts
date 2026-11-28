export interface ConfirmOptions {
  title: string
  message: string
  confirmLabel: string
  action: () => void | Promise<void>
}
