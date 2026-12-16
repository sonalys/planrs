import '@testing-library/jest-dom/vitest'
import { cleanup } from '@testing-library/svelte'
import { afterEach, beforeAll, expect } from 'vitest'
import { cdp } from 'vitest/browser'
import '@/app.css'
import { initWasm } from '@/lib/api/wasm'
import { refuseFormatMisfitsForTests } from '@/lib/editor/formatWriteCheck'

function resetNavigatorOnline(): void {
  Object.defineProperty(window.navigator, 'onLine', {
    configurable: true,
    get: () => true,
  })
}

function lockViewportScale(): void {
  const content =
    'width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no'
  for (const doc of [document, window.top?.document]) {
    try {
      const meta = doc?.querySelector<HTMLMetaElement>('meta[name="viewport"]')
      if (meta && meta.content !== content) meta.content = content
    } catch {}
  }
}

async function resetViewportScale(): Promise<void> {
  let scale = window.visualViewport?.scale ?? 1
  try {
    const topScale = window.top?.visualViewport?.scale
    if (typeof topScale === 'number' && topScale !== 1) scale = topScale
  } catch {}
  if (Math.abs(scale - 1) > 0.01) {
    try {
      const session = cdp() as unknown as {
        send: (method: string) => Promise<void>
      }
      await session.send('Emulation.resetPageScaleFactor')
    } catch {}
  }
}

resetNavigatorOnline()
lockViewportScale()
refuseFormatMisfitsForTests(true)

const NO_WASM_BROWSER_TEST =
  /(?:NoticeStack|FloatingMenu|SearchPicker|ViewLayout|SegmentedControl|Select|Breadcrumb|SidebarMenu|Sidebar|pageBlocks|widgetFrameWhitespace|touchDrag|ColorField|PresenceAvatars|UserProfile|DictValueEditor|ListValueEditor|PropertyValueEditor|TableColumnEditorPanel|PageTitle|PageToc|themeRuntime|appShell|focusNavigation|pageSectionFocus|textSelectionState|ExpressionField|PluginApiExplorer|PluginsTab|CommentsBlock|PollBlock|RecurringTasksBlock|LinkPreviewCard|PageSections\.awarenessLayout|propertyTable|ViewTableCell|cellEditorSurface|EmbedBlock|FlowCanvas|ValueTreePicker)\.browser\.test\.ts$/

beforeAll(async () => {
  await resetViewportScale()
  const testPath = expect.getState().testPath ?? ''
  if (!NO_WASM_BROWSER_TEST.test(testPath)) {
    await initWasm()
  }
})

afterEach(async () => {
  cleanup()
  resetNavigatorOnline()
  lockViewportScale()
  await resetViewportScale()
})
