export { PAGE_BODY_ROOT } from '@/lib/editor/storedNames'

export function richTextRoot(section: string): string {
  return `text:${section}`
}
