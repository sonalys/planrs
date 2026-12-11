# Math Block Specification

Status: implemented (2026-12-11)

Registry: [`docs/specs/README.md`](../../../../../docs/specs/README.md).

Scope: LaTeX display math formula opaque page blocks (`math`): offline rendering
with lazily loaded KaTeX, XSS-safe DOM rendering, inline editing with live
preview and syntax error feedback, helper snippets, copying LaTeX source,
horizontal scrolling for wide equations, empty-state entry flow, and read-only
rendering for viewers.

Implemented by: `MathBlock.svelte` (display mode, inline editor, live preview,
copy action, and snippet insertion), `models/page/math.ts` (`MathBlockConfig`,
`MAX_MATH_LATEX_LENGTH`, `parseMathConfig`, `MATH_SNIPPETS`, and snippet
insertion), and `styles/math-block.css` (`.math-card`, `.math-display`,
`.math-card-actions`, `.math-editor`, `.math-error`, and `.math-snippets`).

Related specs: [`PageSections.spec.md`](../page/PageSections.spec.md)
(`FR-SECTION`), DR-0060 (CRDT block storage), DR-0067 (tolerant readers),
DR-0083 (pure models and components), DR-0086 (opaque block selection tinting),
and DR-0099 (rich opaque page blocks).

## Context

A math block is an opaque page block of type `math` storing a single
`MathBlockConfig` record under the `math` key in `map:blocks` (DR-0099).
KaTeX and its stylesheet are dynamically imported on first math block render
and bundled locally so equations render completely offline without external
network requests.

## Actors

- **Writer** — a member who can write the page (`canWrite = true`); creates and
  edits math formulas, inserts LaTeX snippets, and copies LaTeX source.
- **Reader** — anyone who can read the page (`canWrite = false`); views
  rendered math formulas and copies their LaTeX source without editing
  controls.

## Definitions

- **Math block** — an opaque page block of type `math` holding a math config
  under record key `math` in `map:blocks` (DR-0099).
- **Math config** — `{ latex: string }` holding raw LaTeX display math source,
  bounded to `MAX_MATH_LATEX_LENGTH` (10,000 characters).
- **Math snippet** — a named LaTeX template in `MATH_SNIPPETS` offered as a
  quick-insert button while editing a math block.

## Functional requirements

### Rendering and safety

- **FR-MATH-001** When a math block holds non-empty LaTeX source, the block
  shall lazily load KaTeX and its stylesheet once through a shared module
  loader and render the formula in display mode completely offline without
  making external network requests.
- **FR-MATH-002** When rendering any LaTeX source (stored or edited), the block
  shall render into a dedicated DOM element via
  `katex.render(source, container, { displayMode: true, throwOnError: false, strict: 'ignore', trust: false })`
  and shall never write untrusted markup to `innerHTML`, so untrusted LaTeX
  commands such as `\href`, `\htmlStyle`, and `\htmlData` cannot inject links,
  scripts, or arbitrary HTML attributes.
- **FR-MATH-003** When reading a stored or untrusted math block configuration,
  `parseMathConfig` shall accept any plain object whose `latex` field is a
  string (including `""`), truncate strings longer than `MAX_MATH_LATEX_LENGTH`
  (10,000 characters) without losing the block, and return `undefined` without
  throwing for non-objects or non-string `latex` values (DR-0067).

### Editing and preview

- **FR-MATH-004** When a writer activates a math block's **Edit** button or
  clicks its rendered display area (without an active text selection), the
  block shall enter edit mode showing a labeled monospace LaTeX `<textarea>`
  together with a live KaTeX preview of the draft.
- **FR-MATH-005** While a math formula contains invalid LaTeX syntax, the block
  shall display a clear inline error banner describing the parse error (linked
  to the `<textarea>` via `aria-describedby` and `aria-invalid="true"` in edit
  mode) while keeping the rendered output safe and never crashing.
- **FR-MATH-006** While editing, activating **Done** or pressing
  `Ctrl+Enter` / `Cmd+Enter` outside IME composition
  (`!event.isComposing && event.keyCode !== 229`) shall save the updated
  `{ latex }` config via `onChange` and exit edit mode; activating **Cancel**
  or pressing `Escape` outside IME composition shall discard unsaved edits and
  exit edit mode without calling `onChange`.
- **FR-MATH-007** While editing, the block shall present compact snippet
  buttons (`MATH_SNIPPETS`) that insert the chosen LaTeX template into the
  `<textarea>` at the current selection (or end) and update the live preview
  immediately.

### Copying, scrolling, empty state, and permissions

- **FR-MATH-008** When a math block holds non-empty LaTeX source, both readers
  and writers shall have a **Copy LaTeX** button that writes the raw LaTeX
  source to the clipboard and announces the copy outcome (**Copied** or
  **Copy failed**) in a status live region outside the button; card actions
  shall reveal on hover or focus-within on pointer devices and stay visible on
  devices that cannot hover.
- **FR-MATH-009** When a rendered formula is wider than the block's column, the
  formula display surface shall scroll horizontally inside the card rather than
  overflowing or clipping the equation.
- **FR-MATH-010** When a math block has empty or whitespace-only LaTeX source,
  a writer shall see a prompt button to add a formula (and the block shall open
  directly in edit mode when `initialEditing` is `true`), whereas a reader
  (`canWrite = false`) shall see a read-only display with no edit controls and
  shall never enter edit mode on click or when `initialEditing` is `true`.

## Out of scope

- Inline math nodes inside `text:body` paragraphs (DR-0099).
- Custom user-defined LaTeX macro registries shared across blocks.
- Exposing math blocks as live view sources (`VIEWABLE = false`, DR-0099).

## Acceptance criteria

- `FR-MATH-003`, `FR-MATH-007` — `web/src/lib/models/page/math.test.ts` proves
  tolerant parsing (`parseMathConfig`) accepts empty and valid strings, drops
  unknown fields, truncates inputs over `MAX_MATH_LATEX_LENGTH` without losing
  the block, returns `undefined` without throwing on invalid inputs, exposes
  the `MATH_SNIPPETS` helper list, and inserts snippets cleanly at cursor or
  selection ranges.
- `FR-MATH-001`, `FR-MATH-002`, `FR-MATH-004`–`FR-MATH-010` —
  `web/src/lib/components/blocks/MathBlock.test.ts` proves lazy offline KaTeX
  rendering in display mode, safe `trust: false` handling blocking `\href` /
  `\htmlStyle` XSS injection without using `innerHTML`, click-to-edit and Edit
  button opening the labeled `<textarea>` with live preview, inline syntax
  error reporting without crashing, Done / `Ctrl+Enter` / `Cmd+Enter` saving
  (respecting IME composition) and Cancel / `Escape` discarding changes,
  snippet button insertion, Copy LaTeX clipboard copy and live-region status
  for both readers and writers, horizontal scroll container markup, empty-state
  prompt and `initialEditing` behavior, and read-only enforcement when
  `canWrite = false`.
