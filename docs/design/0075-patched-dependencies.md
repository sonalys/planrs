# DR-0075: A dependency's bug is fixed by a small patch the web client's install applies, each patch tested and kept until upstream fixes it

Status: accepted (2026-12-06)

## Context

On a page opened straight from its URL, the browser console showed
"TextSelection endpoint not pointing into a node with inline content
(flowSection)". The page editor's collaboration binding,
`@tiptap/y-tiptap` 3.3.1, renders the document it binds over the editor's
first, empty one (`ProsemirrorBinding._forceRerender`) and keeps the
editor's cursor, only clamped to the new document's size, through
`TextSelection.create`. A clamped position can be no text position (a
widget that starts the page, a section's edge), and ProseMirror warns and
places the cursor there. The app cannot avoid it from outside: the
position is whatever the editor held before the shared content arrived.

The repository patched no dependency before this.

## Decision

- A bug in a dependency that the app cannot work around cleanly is fixed by
  a patch to that dependency's published files, made with `bun patch` and
  committed under `web/patches/`, listed in `web/package.json`'s
  `patchedDependencies`; every install applies it.
- A patch is as small as the fix, marks each change with a `planrs patch`
  comment, and has a test that fails without it.
- A patch names the exact version it applies to; upgrading that dependency
  means checking whether upstream fixed the bug, then dropping or
  re-making the patch.
- The first patch: `@tiptap/y-tiptap@3.3.1` sets the kept cursor with
  `TextSelection.between`, which moves each end to the nearest valid text
  position, instead of `TextSelection.create`, in `dist/index.js` and
  `dist/index.cjs`.

## Consequences

- **Positive** — the fix is where the bug is, two lines, and no app code
  has to guess the library's internal state; the console is clean on load.
- **Negative** — an upgrade of a patched dependency fails the install until
  its patch is re-made or dropped; the patch edits built files, so it is
  tied to the build the package ships.
- **Invariants** — opening a page whose stored sections start with no text
  position warns nothing and leaves the cursor in text.
- **Follow-up** — report the bug upstream; drop the patch once a released
  version fixes it.

## Alternatives considered

- **Replacing `TextSelection.create` or `console.warn` at runtime** — would
  change or hide every caller's behaviour, not only the bug's.
- **Giving the editor a first document shaped like the stored one** — the
  stored document is not known when the editor is created, and the clamped
  position can still fall outside text after any remote change.
- **Leaving the warning** — it is a real misplaced cursor, not only noise.

## Code anchors

- `web/patches/@tiptap%2Fy-tiptap@3.3.1.patch` and `web/package.json`
  (`patchedDependencies`) — the patch and where the install applies it.
- `web/src/lib/components/editor/RichTextEditor.flow.collab.test.ts`
  ("opens a page whose sections are stored, starting with a widget, without
  a selection warning") — fails without the patch.
