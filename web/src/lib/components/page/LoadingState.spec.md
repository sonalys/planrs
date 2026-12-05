# Loading State Specification

Status: implemented (2026-11-29)

Registry: [`docs/specs/README.md`](../../../../../docs/specs/README.md).

Scope: the visual placeholders shown while page block content and reference
picker data are still loading. Data fetching, caching, retries, and offline
behavior are out of scope.

Implemented by: `ChecklistBlock.svelte`, `ReferencePicker.svelte`, and the
shared `.skeleton` rules in `web/src/app.css`.

## Actors

- **Reader** — opens a page and may not have write access.
- **Writer** — a member with write access to the page.

## Definitions

- **Skeleton placeholder** — a grey surface with a moving highlight that
  occupies the space the pending content will use.

## Functional requirements

### Checklist entries

- **FR-LOADING-001** While a checklist entry's referenced values have not
  loaded, the checklist shall show a skeleton placeholder in place of the
  entry label, and shall replace it with the label once the values load.
  *Withdrawn with `FR-CHECK-089` (DR-0068 package 6a-1b): no entry has
  values of its own to load; an entry is read with its page
  (`FR-CHECK-093`).*

### Reference picker

- **FR-LOADING-002** While the reference picker is resolving a target's
  sections and properties, the picker shall show skeleton rows in the results
  area, and shall replace them with the resolved rows once loading finishes.

## Acceptance criteria

- `FR-LOADING-001` — withdrawn with `FR-CHECK-089`; its test went with the
  unloaded-entry branch it covered.
- `FR-LOADING-002` — `ReferencePicker.test.ts` renders the picker in its
  loading state and asserts the skeleton rows are present, then renders the
  resolved rows and asserts the skeletons are gone.
