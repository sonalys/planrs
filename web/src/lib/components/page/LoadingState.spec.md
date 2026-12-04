# Loading State Specification

Status: implemented (2026-12-04)

Registry: [`docs/specs/README.md`](../../../../../docs/specs/README.md).

Scope: the visual placeholders shown while page block content and reference
picker data are still loading, and the startup screen while the app itself
downloads. Data fetching, caching, retries, and offline behavior are out of
scope.

Implemented by: `ChecklistBlock.svelte`, `ReferencePicker.svelte`, and the
shared `.skeleton` rules in `web/src/app.css`; for the startup screen,
`web/src/lib/api/wasmDownload.ts` (counting what arrives), `initWasm` in
`web/src/lib/api/wasm.ts` (fetching the module), `StartupSplash.svelte`, and
`.splash-progress` in `web/src/app.css`; `web/public/sw.js` hands a response
on before storing its copy, so the download is counted as it arrives.

## Actors

- **Reader** — opens a page and may not have write access.
- **Writer** — a member with write access to the page.

## Definitions

- **Skeleton placeholder** — a grey surface with a moving highlight that
  occupies the space the pending content will use.
- **App download** — fetching the app's WASM core, the largest file the app
  needs before it can open a workspace. It is under way from the app opening
  until the core is ready to use or has failed to load, so it also covers a
  core served from the device's cache, which arrives at once.
- **Startup screen** — what the app shows from opening until it knows which
  screen comes first (setup, sign-in, an invitation, or the workspace).

## Functional requirements

### Checklist entries

- **FR-LOADING-001** While a checklist entry's referenced values have not
  loaded, the checklist shall show a skeleton placeholder in place of the
  entry label, and shall replace it with the label once the values load.

### Reference picker

- **FR-LOADING-002** While the reference picker is resolving a target's
  sections and properties, the picker shall show skeleton rows in the results
  area, and shall replace them with the resolved rows once loading finishes.

### Startup

- **FR-LOADING-003** While the app download is under way, the startup screen
  shall show a progress bar, labelled as the download, filled in proportion
  to how much of the app has arrived.
- **FR-LOADING-004** While the app download is under way, the startup screen
  shall show the size downloaded so far and the total size, in bytes with a
  unit (for example "3.1 MB of 9.4 MB"), and keep both current as the
  download advances.
- **FR-LOADING-005** While the total size of the app download is not known
  (the server does not state it, or states the size of a compressed
  transfer), the startup screen shall show the size downloaded so far alone,
  once any of it has arrived, and a progress bar that reports no proportion.
  A stated size that the download outgrows counts as not known.
- **FR-LOADING-006** When the app download ends, whether the app arrived or
  the download failed, the startup screen shall replace the progress bar and
  sizes with its workspace loading message; a failure is reported as before
  (`FR-NOTICE`).
- **FR-LOADING-007** While the app download is under way and its total size
  is known, the startup screen shall show the percentage downloaded as a
  whole number rounded down (for example "41%"), so that 100% shows only
  once all of the app has arrived; without a known total it shall show no
  percentage.

## Acceptance criteria

- `FR-LOADING-001` — `ChecklistBlock.test.ts` renders an unloaded entry and
  asserts the skeleton is present and no label editor is mounted; entries that
  have loaded render the editor instead.
- `FR-LOADING-002` — `ReferencePicker.test.ts` renders the picker in its
  loading state and asserts the skeleton rows are present, then renders the
  resolved rows and asserts the skeletons are gone.
- `FR-LOADING-003`–`FR-LOADING-007` — `wasmDownload.test.ts` tracks a
  response and asserts the sizes reported chunk by chunk, the same response
  handed on unread, no total for a compressed transfer or a missing or
  outgrown length, a failed response not counted, and a download that stays
  over; `wasm.test.ts` asserts that `initWasm` counts the module and ends the
  download when it loads, when the server refuses it, and when the network
  fails;
  `StartupSplash.test.ts` asserts the labelled bar's value and maximum, the
  "downloaded of total" text with its percentage (99% one byte short, 100%
  with all of it), the indeterminate bar with the downloaded size alone and
  no percentage (also when a stated size is outgrown), and the loading message once the download ends.
- Running-app check: with the network throttled, reloading the app shows the
  bar filling and the sizes and percentage counting up, then the workspace.
