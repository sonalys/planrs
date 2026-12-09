# Testing the frontend in a browser

This is an agent how-to, not a specification. Behavior requirements live in the
co-located `*.spec.md` files; this page only covers how to drive the web client
efficiently and avoid the traps that have wasted time before.

## Pick the cheapest level that can fail

| Level | Use it for | Command |
| --- | --- | --- |
| jsdom unit/component tests | Logic, props, rendering, events that do not need layout or a real selection | `bun run --cwd web test <path>` |
| Browser component tests | Real hit testing, selection, focus, drag, z-index, toolbar placement | `bun run --cwd web test:browser` |
| Running app + browser tool | Routes, the real app shell, real GraphQL/WebSocket data, seeded demo pages, service worker, anything that depends on collaboration | see below |

Do not build a separate preview page for a regression you can reproduce in the
running app. The live app is the acceptance venue. Use the harness only when a
browser test needs a component in isolation.

## Browser component tests

```sh
bun run --cwd web test:browser                     # all Chromium tests
bun run --cwd web vitest run --config vitest.browser.config.ts \
  src/lib/components/page/PageSections.selection.browser.test.ts
```

- The checked-in config runs one **mobile/touch** Chromium instance at
  `414x896` with `hasTouch`/`isMobile`. Desktop-only behavior needs a temporary
  config (see Firefox below) with a desktop viewport.
- `CHROMIUM_PATH` selects the binary. Without it the config uses
  `/usr/bin/chromium-browser` or Playwright's Chromium.
- Playwright is a library dependency; do not run `playwright install`.

### Run selected tests in Firefox

The suite only has a Chromium instance, but the selection/focus bugs this repo
hits are usually Firefox-specific. Use a throwaway config, never commit it:

```sh
cd web
cp vitest.browser.config.ts .vitest-firefox.config.ts
# In the copy: replace the whole playwright({...}) options block with
#   provider: playwright(),
# replace the instance with
#   instances: [{ browser: 'firefox' }],
# and set viewport: { width: 1024, height: 800 } for desktop layout.
bunx vitest run --no-file-parallelism --config .vitest-firefox.config.ts \
  src/lib/components/page/PageSections.selection.browser.test.ts
rm .vitest-firefox.config.ts
```

`--no-file-parallelism` keeps output readable. Always delete the temporary
config afterwards; `git status` must stay clean.

## Run the real app

To look at the running app (screenshot, browser check, or API call), do not
check ports, processes, containers, or `/tmp/opencode/deployments` first and do
not read the scripts: `agent-env.sh up` reuses this checkout's preview when one
is already running, picks free ports and a loopback host, builds server + WASM,
signs in, and seeds demo content (use `up --empty` to skip demo seeding). A
read-only look needs no worktree of its own.

1. Start the preview daemon from the checkout/worktree root (background /
   daemon mode, no timeout):
   ```sh
   bash scripts/agent-env.sh up
   ```
2. Wait until ready and get the URL, credentials, and page target:
   ```sh
   bash scripts/agent-env.sh wait --page "Feature tour"   # omit --page for welcome page
   ```
   Prints `ready <url>`, `env: <file>`, `username: <name>`,
   `password: <password>`, `containers: <names>`, `pids: ...`, and
   `browser: <snippet>`.
3. Open or inspect the preview:
   - **Antigravity (`browser` subagent):** delegate the `ready <url>` and
     printed credentials/page to the `browser` subagent.
   - **OpenCode (`tools.browser`):** paste the printed `browser:` snippet into
     `execute`; it returns `{ tabID, login, shown, signedIn, title, blocks }`.
   - **Headless screenshot (no interactive browser tool):** run
     `bash scripts/agent-env.sh shot --page "Feature tour"` (optional `--full`,
     `--width`, `--height`, `--out FILE`) and read the printed PNG path. Do not
     write ad-hoc Playwright scripts for screenshots.

`bash scripts/agent-env.sh blocks --page "Feature tour"` prints stored blocks
(e.g. `blocks: text×10, checklist, view(canvas)`) without a browser. Both `shot`
and `blocks` append a compact 1-line `telemetry:` footer summarizing traces,
SQL counts, and any backend/browser errors emitted during the check (DR-0088).
For deeper inspection, run `bash scripts/agent-env.sh mark` before an action
and `bash scripts/agent-env.sh inspect [digest|errors|sql|http|auth|ws|crdt|frontend|trace <prefix>] --since <mark>`
afterward (see [`workspace-workflow.md`](workspace-workflow.md#token-efficient-telemetry-queries-dr-0088));
pass `--otlp-forward <url>` to `up` if you also want to tee OTLP to a local UI
(such as Grafana `otel-lgtm` or Aspire Dashboard). For API checks, reuse the
session cookie jar:
`curl -b /tmp/opencode/deployments/<checkout>.cookies "<url>api/…"`.

Leave the daemon running when finished so the user can inspect or stop it. If
the `up` task stops while you are working (e.g. user closed it and the preview
no longer answers), do **not** restart `up` on your own — tell the user the
preview is down and continue work that needs no preview. Run
`bash scripts/agent-env.sh down` only when asked or before removing a worktree
after merge (a preview cannot outlive its checkout). `up --fresh` discards a
stale container; `up --rebuild` forces WASM rebuild. Never start the backend,
Vite, or Postgres by hand when `agent-env.sh` works.

Take a screenshot of the tab:

```js
await tools.browser.screenshot({ tabID })
```

Read a page's blocks in the tab: each one is a `section.page-block` with
its id in `data-page-section`, and a class names its type: `text-block`
(headings are rich text too), `checklist-block`, `table-block`,
`canvas-block`, `image-section`, `link-section-block`, or `flow-run`. A
view of another page's block is a `checklist-block` or `table-block`
section with `view-block` whatever it shows, so the example names it by
what renders inside: `view(canvas)`, `view(checklist)`, `view(table)`,
`view(image)`, or `view(text)`. See `PageSections.svelte`.

```js
const blocks = (await tools.browser.evaluate({ tabID, script: "const kind = (el) => el.querySelector('.canvas-root') ? 'canvas' : el.querySelector('.checklist') ? 'checklist' : el.querySelector('.table-cell, table') ? 'table' : el.querySelector('img') ? 'image' : 'text'; const own = { 'text-block': 'text', 'checklist-block': 'checklist', 'table-block': 'table', 'canvas-block': 'canvas', 'image-section': 'image', 'link-section-block': 'link', 'flow-run': 'flow' }; return [...document.querySelectorAll('section.page-block[data-page-section]')].map((block) => ({ id: block.dataset.pageSection, type: block.classList.contains('view-block') ? `view(${kind(block)})` : Object.keys(own).filter((name) => block.classList.contains(name)).map((name) => own[name])[0], text: block.innerText.slice(0, 40) }))" })).value
```

### Manual reference (only when the script cannot be used)

The backend serves the API and WebSocket; Vite serves the UI with HMR.
These are the steps `scripts/agent-env.sh` automates.

1. **Session-owned Postgres container.** Start a container of your own, named
   after your worktree, on a free port, and record it in your env file:

   ```sh
   docker run -d --name planrs-<task_slug>-pg \
     -e POSTGRES_USER=planrs -e POSTGRES_PASSWORD=planrs -e POSTGRES_DB=planrs \
     -p 127.0.0.1:<db-port>:5432 postgres:19-alpine
   ```

   Never create a database, role, or table in a container another session
   started, even when its port answers and its credentials are in a readable
   env file. It belongs to that session: it is reset or removed when that
   session cleans up, and your data in it confuses that session's checks. Use
   a shared server only when the user names one as shared.

2. **Backend binary of your own.** A linked worktree builds into a Cargo
   target directory of its own (DR-0041) when Cargo runs through `make`,
   `scripts/cargo`, or the build script. Build with the script, which also
   copies the binary to a session-owned path, so a later build cannot replace
   the one that is running:

   ```sh
   bash scripts/session-build.sh server   # prints /tmp/opencode/deployments/<worktree>.planrs
   ```

   Run that copy, not `cargo run` or the target directory's `debug/planrs`.

3. **Backend on a session port.** `web/vite.config.ts` proxies `/api`,
   including the WebSocket upgrade, to `PLANRS_API_TARGET` and defaults to
   `http://127.0.0.1:3000`. Check the port first with `ss -ltn`; if another
   session holds 3000, pick a free port and pass the same origin to Vite in
   step 5.

   ```sh
   DATABASE_URL=postgres://planrs:planrs@127.0.0.1:<db-port>/planrs \
   PLANRS_ADDR=127.0.0.1:<backend-port> \
   PLANRS_COOKIE_SECURE=false \
   setsid /tmp/opencode/deployments/<worktree>.planrs \
     > /tmp/opencode/deployments/<worktree>.backend.log 2>&1 < /dev/null &
   ```

   Wait for `Listening on 127.0.0.1:<backend-port>`. The process only serves
   the UI when `web/dist` exists, so in development use Vite. Record the PID of
   the process that listens (`ss -ltnp`), not of `setsid`.

4. **WASM core of your own.** A worktree has no `web/src/wasm` until it is
   generated, and the app shows `WASM failed to load` without it. Generate it
   with `bun run --cwd web build:wasm`, which runs
   `scripts/session-build.sh wasm`. Test runs need no such step: every
   Vitest run (`bun run test`, `bun run test:browser`) builds it first when
   it is missing or older than the Rust sources.

5. **Vite on a session host and port.** Browsers keep cookies per host, not
   per port, and every session's browser tabs share one cookie jar. Two
   previews on `127.0.0.1` therefore share the session cookie: signing in or
   out of one signs the other in or out. Give the preview a loopback address
   of its own (Linux routes all of `127.0.0.0/8` to loopback, and browsers
   treat it as a secure origin), derived from the same slug as the ports:

   ```sh
   WEB_HOST=127.0.$((slug / 256)).$((slug % 256 + 2))   # never 127.0.0.1
   PLANRS_API_TARGET=http://127.0.0.1:<backend-port> \
   bun run --cwd web dev --host "$WEB_HOST" --port <port> --strictPort
   ```

   Only the address the browser opens needs to differ; the backend may stay
   on `127.0.0.1`, since Vite proxies `/api` to it.

   Record `WEB_HOST`, the PID, and the log path under
   `/tmp/opencode/deployments/`. Open `http://$WEB_HOST:<port>/`, and use that
   same host, not `127.0.0.1` or `localhost`, for the app and Playwright so the
   session cookie matches.

6. **First visitor creates the admin.** The setup screen calls `POST /api/setup`;
   the workspace starts empty. To get the demo pages, click **Add demo content**
   on the empty-workspace screen (`FR-SEED-010`). Usernames accept only letters,
   numbers, hyphens, and underscores. On later visits the app shows the sign-in
   form.

7. **Tear down only what you started.** Stop the PIDs and remove the container
   recorded in your env file, then delete your files under
   `/tmp/opencode/deployments/`. A dev server, backend, or container that no
   env file claims may belong to a session that is still running: report it to
   the user instead of stopping it.

## Drive the app with the in-app browser tool

Use the in-app `browser` tools for interactive inspection: `tabs.open`, `wait`,
`snapshot`, `click`, `fill`, `evaluate`, and `screenshot`. The user can see the
tab beside the conversation, and it reuses the session already open.

Do **not** launch a separate Chromium through Playwright for one-off probes,
measurements, or screenshots. A fresh `chromium.launch(...)` per check is slow,
loses the signed-in tab, and hides the work from the user. Keep Playwright for
checked-in browser tests and for repeatable scripted automation where the
in-app tool cannot express the gesture.

Load the `browser` skill before the first call. Useful calls: `tabs.open`,
`wait` (selector/text/delay), `evaluate`, `screenshot`, `snapshot`, `find`.

- Tabs are **session-scoped**. A tab ID from another session or a closed tab
  fails with `tab_unavailable`; open a new tab instead.
- Close extra tabs on the same page before taking screenshots. Each tab
  publishes awareness, and a second tab's caret/selection decorations will
  appear in your screenshot and look like a bug.
- `browser.evaluate` returns DOM facts; `browser.screenshot` is for the user's
  judgment. Use both.
- Sign in through the visible form with `snapshot`/`fill`, or use `evaluate`
  only when the form has no accessible label.

If a check truly needs Playwright (for example a real multi-step mouse drag in a
checked-in test), import the app's Playwright build and use real input APIs:

```js
import { chromium, firefox } from './web/node_modules/playwright/index.mjs'

const browser = await chromium.launch({ executablePath: '/usr/bin/chromium-browser' })
const page = await browser.newPage({ viewport: { width: 1200, height: 900 } })
```

### Sign in

The sign-in inputs are unlabeled and the username input has **no `type`
attribute**. `input[type="text"]` matches nothing even though `el.type` reports
`"text"` in the DOM. Use:

```js
await page.goto('http://<web-host>:<port>/')
await page.locator('input[autocomplete="username"]').fill('admin')
await page.locator('input[type="password"]').fill('<password>')
await page.getByRole('button', { name: 'Continue' }).click()
```

On a fresh database, fill the setup form instead (`Username`,
`Password`, `Confirm password`, then `Create admin account`).

Then navigate by hash URL and wait for a real sentinel, not a sleep:

```js
await page.goto('http://<web-host>:<port>/#/w/<folder>/p/<page>')
await page.waitForSelector('.check-row .rich-text-content', { timeout: 20000 })
```

### Real gestures vs synthetic events

- **Native selection, caret, drag, and hover only happen with
  `page.mouse`/`page.keyboard`.** `dispatchEvent(new PointerEvent(...))` is fine
  for unit-level logic, but it does not move the browser selection.
- `locator.click()` is a press and release. To catch a row that moves while the
  pointer is down, hold the button and measure in between:

  ```js
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.waitForTimeout(400)
  const held = await row.boundingBox()
  await page.mouse.up()
  const after = await row.boundingBox()
  ```

- Drag in several steps with small waits; one jump can be discarded by the
  browser as a click.
- A probe that types or undoes leaves state behind. Reload or use a fresh
  context before the next probe; otherwise a later drag measures a re-rendered
  or scrolled page.

### Measure what the requirement says

```js
const rects = await page.evaluate(() => {
  const sel = window.getSelection()
  const range = sel?.rangeCount ? sel.getRangeAt(0) : null
  const tops = range ? [...range.getClientRects()].map(r => r.top) : []
  const bars = [...document.querySelectorAll('.rich-text-toolbar')]
    .filter(el => el.parentElement === document.body)
    .map(el => el.getBoundingClientRect().bottom)
  return { selectionTop: tops.length ? Math.min(...tops) : null, bars }
})
```

For a click that must not move a row, compare `boundingBox().y` before, while
held, and after. For a caret, type a character into the clicked label, read the
label text, then undo it (`Control+z` or `Backspace`) and verify the original
text is back. Take a screenshot of the final state; do not rely on the numbers
alone when the requirement is visual.

## Read state at a source line (breakpoints)

To see what a function holds at one line, set a breakpoint instead of adding
`console.log` to the source. Nothing is edited, so there is no hot reload
between the reproduction and the reading, nothing to strip before committing,
and each reading comes with the call stack that led there.

`scripts/agent-debugger.mjs` does it through the Chrome debugger protocol. It
takes a source file and the line number the editor shows, maps the line through
Vite's source map, and resumes on its own after every reading:

```js
import { launch } from '<repo>/scripts/agent-debugger.mjs'

const { page, debug, close } = await launch()
// Sign in and open the page first: a file can only be found once it is loaded.

await debug.breakAt('src/lib/components/page/PageSections.svelte', 833, {
  read: 'JSON.stringify({ key: event.key, crossed, offset: target && target.offset })',
  when: "event.key === 'ArrowUp'", // optional: pause only on these calls
})
await page.keyboard.press('Shift+ArrowUp')
console.log(debug.hits) // [{ at, function, stack, value }]

// Record without pausing, where a pause would change the outcome.
await debug.logAt('src/lib/navigation/selectionStops.ts', 120, '[focus.offset, direction]')
console.log(await debug.logs())
await close()
```

- This is one of the cases that needs Playwright: the in-app `browser` tools
  have no debugger. Write the probe in the scratchpad, not in the repository.
- `read` runs in the scope of that line, so parameters and `let`/`const` locals
  are read by name. A line holds its values only **after** it ran: to read what
  a statement assigned, break on the next line.
- **Svelte state is a signal in the served code.** For a `$state` or `$derived`
  variable, write `$.get(name)`; the bare name is the signal object. A prop is
  `$$props.name`; its bare name is not a variable there. Plain variables and
  everything in `.ts` files read as written.
- Return plain data. A DOM node or a signal cannot be returned by value and
  fails with `Object reference chain is too long`; pick the fields you need,
  usually inside `JSON.stringify(...)`.
- A pause stops the page while it is read. For a drag, focus, `selectionchange`,
  or timer bug, use `logAt`: it evaluates in place and never pauses.
- Set the points after the last edit to that file. A hot update serves a new
  script; a point set before it stays on the old one.
- One point per line. To read more at the same line, put it in the same `read`.
- Browser component tests (`vitest --config vitest.browser.config.ts`) are not
  reachable this way; a temporary `console.log` is still the tool there.

## Editor modes: why a fix may not show up

The live app currently renders **legacy flow-run editors**: text sections in one
ProseMirror run, each checklist/table/view in its own widget. The
**single-page root** is an opt-in prototype and is not wired into the app's page body (`PageBody.svelte`).
`PageSections` only uses it when all of these are true:

```ts
usePageRoot = singlePageRoot && !pageReorderMode && !collabDoc
```

`collabDoc` is set for every live page, so passing `singlePageRoot` alone still
renders the legacy path. To verify root-only behavior in the real app:

1. Temporarily pass `singlePageRoot` from
   `web/src/lib/components/app/PageBody.svelte` and drop
   `&& !collabDoc` from `usePageRoot`.
2. Reload; confirm `document.querySelector('[data-page-root]')` is not null.
3. Reproduce and measure. The root prototype must not be driven with live
   collaboration in committed code; revert both edits before committing.
4. State in your report that the page-root mode was temporarily enabled and is
   not part of the live app.

The browser-test harness (`web/src/test/PageSectionsHarness.svelte`) defaults
`singlePageRoot` to `true`; that is the only place the root is on by default.

## Efficiency lessons

- Reuse the running app tab through the in-app browser tool. A new
  `chromium.launch(...)` per probe is slow, loses the signed-in session, and
  hides the check from the user. Keep Playwright for checked-in tests.
- Instrument the failing transition before patching. For a selection or drag
  bug, log `selectionchange`, `setBaseAndExtent`, the active drag target, and the
  relevant `contenteditable` mutations for one gesture; then change one thing.
  Several blind fixes to the selection bridge cost more than one instrumented
  reproduction. In the running app, read the values with a breakpoint or a
  no-pause log point (see above) instead of editing `console.log` in and out.
- In flow-editor browser tests, re-query section nodes **after** `waitFor`.
  Capturing `[data-section-id]` before the editor finishes rendering leaves a
  stale reference whose `outerHTML` is empty even though the live editor has the
  content.
- Before fixing a failing browser test, run it at `HEAD` in a temporary worktree
  (`bash scripts/worktree-new.sh <slug>`, never symlink `web/node_modules` —
  `scripts/web-install.sh` hardlinks from `~/.bun/install/cache`, DR-0080). If
  it also fails there, decide explicitly whether it belongs to the task instead
  of assuming the current diff caused it.
- Run the narrow browser test file after each behavior change; run
  `bun run --cwd web test:browser` once before landing, and land via
  `make merge-land` (see [`workspace-workflow.md`](workspace-workflow.md)). Do
  not repeat gates on `main` after landing.
- Destructive drag, delete, and reorder probes dirty the preview database.
  Use a session-owned database for them, or reset the preview and recreate the
  admin before the final screenshots.
- Before committing, run `git diff --check` and search the diff for `DBG`,
  `TEMP`, and stray `console.log` calls.

## Before you say "verified"

- No new console errors or Svelte warnings in the running app
  (`page.on('console')` or `browser.console`).
- Browser tests pass in Chromium, plus the Firefox subset for selection/focus,
  drag, or toolbar changes.
- Land from the linked worktree via `make merge-land` (runs affected cached
  checks, rebases if needed, and merges onto `main`; never re-run gates on
  `main` afterwards).
- Clean up: stop only the PIDs you recorded, drop your session database, remove
  temporary vitest configs and preview files, and leave `git status` clean.

## Short pitfall list

| Symptom | Cause / fix |
| --- | --- |
| `input[type="text"]` waits forever | Username input has no `type` attribute; use `input[autocomplete="username"]` |
| Login works once, second navigation fails | Cookie/host mismatch; use the session's own `WEB_HOST` everywhere and wait for the form |
| Signed out for no reason, or signed in as someone else | Another session's preview shares your host; move yours to its own `WEB_HOST` (step 5 of "Manual reference") |
| Click test passes but users see a jump | `click()` releases before measuring; hold the mouse button |
| Drag selects a whole widget instead of text | Synthetic events or a path that never crosses an editor boundary; use real mouse moves in steps |
| Toolbar looks below the selection | Check the centered editor's toolbar, not every `.rich-text-toolbar`; filter `parentElement === document.body` |
| Screenshot has extra carets/highlights | Another tab is publishing awareness; close it and reload |
| Behavior "not fixed" in the app | Legacy flow editors are active; see editor modes above |
| Vite proxy 404/502 | Backend is not where the proxy points; set `PLANRS_API_TARGET` to its origin (default `http://127.0.0.1:3000`) |
| Works locally, fails in CI | Browser tests use a mobile/touch viewport; check breakpoints |
| Breakpoint read fails with `Object reference chain is too long` | The expression returned a Svelte signal or a DOM node; use `$.get(name)` and return plain fields |
| Breakpoint never hits after an edit | The hot update served a new script; set the point again |

For commands and layout, see [`../README.md`](../README.md),
[`../../web/README.md`](../../web/README.md), and [`../../AGENTS.md`](../../AGENTS.md).
