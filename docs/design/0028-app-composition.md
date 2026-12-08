# DR-0028: The app is domain modules with module-level state, and `App.svelte` is the shell

Status: accepted (2026-12-01); amended by [DR-0083](0083-frontend-domain-layout-and-boundaries.md) (2026-12-08): `web/src/lib/{app,models}/` are organized into domain subdirectories, `localStorage` helpers split into `web/src/lib/storage/`, `app/core/` lifecycle decouples foundational modules from feature domains, and Option A boundaries are enforced by `web/src/lib/architecture.test.ts`

## Context

`web/src/App.svelte` had grown to 15,890 lines: one component holding 198
state variables, 68 derived values, 556 functions, 23 effects, and 1,300
lines of markup. Almost none of it was separable as it stood: 16 of the 556
functions used no component state, so helpers could not simply be lifted out.
Every feature read and wrote variables declared somewhere else in the same
script, and the markup referenced 458 of the script's bindings.

Nothing tests `App.svelte` directly. Component and browser tests mount the
components it renders, so a split had to be one a type checker can verify and
that leaves each moved statement recognisably the same.

## Decision

The app's state and behavior live in domain modules under `web/src/lib/app/`,
and `App.svelte` is the shell that composes them.

- **One module per domain.** `share.svelte.ts`, `routing.svelte.ts`,
  `tableCells.svelte.ts`, and so on. A module owns its state and the
  functions that act on it. Functions are plain exported functions and are
  imported by name.
- **State another module reads is a field of the module's store.** Each
  module that shares state exports one object, named `<module>State`
  (`routingState.selectedId`, `authState.session`), an instance of a class
  whose fields are `$state`, `$derived`, or plain values that were never
  reactive (sockets, timers). State no other module needs stays a
  module-level `let`, unexported. A few long-lived objects are exported as
  constants beside the store (`workspace`, `emojiDrawer`, socket maps).
- **Stores are created when their module loads**, not when the app mounts.
  There is one app per page, so the stores are singletons.
- **Effects are named functions** in the module whose state they maintain.
  `App.svelte` registers them (`$effect(syncRouteHash)`) in one list, in the
  order they ran before the split. Startup and the document-level listeners
  are `startApp` in `boot.ts`.
- **Views import what they show.** The components under
  `web/src/lib/components/app/` (`PageView`, `PageBody` and the table cell,
  header, and editor-panel components it renders, `AppSidebar`, `AppTopbar`,
  `AppOverlays`, `WindowEvents`) import stores and functions directly rather
  than receiving them as props. The shared components they render still take
  props and know nothing about the stores.
- **`main.ts` imports `App.svelte` dynamically**, after
  `resetLegacyWorkspaceCaches()`. Stores read the workspace caches as their
  modules load, and that must not happen before the reset.

## Consequences

- **Positive** — a feature's state and logic are in one file of a few hundred
  lines; the anchors in specs name a module instead of a 15,000-line file;
  a module can be imported by a test without mounting the app.
- **Negative** — state is global to the page. A test that touches a store
  must reset what it changed, and a second app instance on one page would
  share state. Modules import each other in cycles; that is safe only under
  the invariant below.
- **Invariants**
  - A module does not read another module's store or exported constant, or
    call a function that does, while it is being evaluated
    (`moduleLoad.test.ts` loads each module first, on its own). Store field initialisers may read
    constants, the caches, and fields of their own store; everything else is
    read inside functions, `$derived`, or effects. Breaking this fails at
    load with a reference error, in whichever import order happens to apply.
  - Effects are registered only by `App.svelte`. An effect needs the
    component as its owner, and the order of the list is the order they run.
  - Shared components under `web/src/lib/components/` other than `app/` do
    not import from `web/src/lib/app/`.
  - `App.svelte` is not imported statically by `main.ts`.
- **Follow-up** — the modules were cut along the regions the old file already
  had, with state assigned to the module that used it most. Some seams are
  rough: several stores are read widely (`routingState`, `authState`,
  `documentsState`). Narrowing those is ordinary refactoring from here.

## Alternatives considered

- **Controllers created by the component and passed a shared context** —
  keeps state per app instance and makes dependencies explicit. Rejected for
  this step: every function body would change (`this.`, `app.share.`), every
  callback would need binding, and with no tests over `App.svelte` the size
  of that rewrite was the risk. The module layout chosen here does not
  prevent it later; the stores are already classes.
- **Lifting only pure helpers** — there were almost none left to lift.
- **Splitting the markup and passing state down as props** — the page view
  alone would need several hundred props.

## Code anchors

- `web/src/App.svelte` — the shell: the effect list and the route switch.
- `web/src/lib/app/` — the domain modules; `boot.ts` is startup.
- `web/src/lib/components/app/` — the views bound to the stores.
- `web/src/main.ts` — the dynamic import after the legacy cache reset.
- `web/src/lib/app/moduleLoad.test.ts` — every module loads as the entry
  point.
- `docs/specs/README.md` — the code anchor map lists which spec owns which
  module.
