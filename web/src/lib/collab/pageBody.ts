export { PAGE_BODY_ROOT } from '@/lib/editor/storedNames'

export function richTextRoot(section: string): string {
  return `text:${section}`
}

export function mapRoot(name: string): string {
  return `map:${name}`
}

export function listRoot(name: string): string {
  return `list:${name}`
}
