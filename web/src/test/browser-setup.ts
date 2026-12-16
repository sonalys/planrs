import '@testing-library/jest-dom/vitest'
import { cleanup } from '@testing-library/svelte'
import { afterEach, beforeAll, expect } from 'vitest'
import '@/app.css'
import { initWasm } from '@/lib/api/wasm'
import { refuseFormatMisfitsForTests } from '@/lib/editor/formatWriteCheck'

function resetNavigatorOnline(): void {
  Object.defineProperty(window.navigator, 'onLine', {
    configurable: true,
    get: () => true,
  })
}

resetNavigatorOnline()
refuseFormatMisfitsForTests(true)

const NO_WASM_BROWSER_TEST =
  /(?:NoticeStack|FloatingMenu|SearchPicker|ViewLayout|SegmentedControl|Select|Breadcrumb|SidebarMenu|pageBlocks|widgetFrameWhitespace|touchDrag|ColorField|PresenceAvatars|UserProfile|DictValueEditor|ListValueEditor|PropertyValueEditor|TableColumnEditorPanel|PageTitle|PageToc|themeRuntime|appShell|focusNavigation|pageSectionFocus)\.browser\.test\.ts$/

beforeAll(async () => {
  const testPath = expect.getState().testPath ?? ''
  if (!NO_WASM_BROWSER_TEST.test(testPath)) {
    await initWasm()
  }
})

afterEach(() => {
  cleanup()
  resetNavigatorOnline()
})
