# planrs agent instructions

This repository uses specification-driven development (SDD). Specifications are
the source of truth for intended behavior; design records explain decisions and
tradeoffs; tests are the executable acceptance evidence. Read this file before
changing behavior, then load only the documents a task needs.

## Start here

| Need | Read |
| --- | --- |
| Product intent, actors, cross-cutting requirements | [`docs/specs/product.spec.md`](docs/specs/product.spec.md) |
| Every spec, requirement prefix, code anchor, and verification path | [`docs/specs/README.md`](docs/specs/README.md) |
| Why the system is built this way | [`docs/design/README.md`](docs/design/README.md) |
| Documentation map and conventions | [`docs/README.md`](docs/README.md) |
| Commands and local gate | [`README.md`](README.md), [`Makefile`](Makefile) |

Feature specs are co-located with the code they govern as `*.spec.md`. Do not
move them into `docs/`; the index links to them.

## Non-negotiable rules

1. **Spec first for behavior.** A change that alters observable behavior must
   add or update a requirement in the owning spec, in the same commit as the
   code. New requirements get a new stable ID; never renumber or reuse IDs.
2. **One behavior per requirement.** Use `shall`, state the trigger and the
   observable outcome, and keep implementation details out of the requirement
   text. Put file/function anchors in the spec's implementation notes or
   acceptance criteria.
3. **Tests are evidence, not a replacement for the spec.** Tag the covering
   test with the requirement ID in a comment (for example
   `// FR-SHARE-034`) and name the test file in the spec's acceptance criteria.
4. **Design records capture why.** Add a record under `docs/design/` before
   changing a cross-cutting decision: persistence format, protocol, dependency,
   authorization rule, offline strategy, or any hard-to-reverse tradeoff.
   Supersede an old record; do not rewrite its history.
5. **Keep the index current.** If a spec is added, superseded, or its code
   anchors/status change, update `docs/specs/README.md` in the same commit.
6. **Run the narrowest gate.** Use `make spec-check` for documentation, the
   relevant Rust/web test target for behavior, and `make check` before merging.

## Token-efficient questions

Use the index before opening documents. Prefer `rg` with line numbers and read
only the matching section, not the whole file.

```sh
# What specs exist, and which one owns an area?
rg -n '^\| .*(FR-|NFR-)|^## ' docs/specs/README.md
rg -n '^\| ' docs/specs/product.spec.md

# Find a requirement, then read only its section.
rg -n 'FR-SHARE-03[0-9]' web/src/lib/components/auth/ShareDialog.spec.md
rg -n '^## |^### ' web/src/lib/components/auth/ShareDialog.spec.md

# Which spec or design record mentions this file?
rg -n 'workspaceSocket\.ts' docs/specs/README.md docs/design

# Find the tests that prove a requirement, then run only them.
rg -n 'FR-REL-035|offline queue' web/src/lib/api/workspaceSocket.test.ts
cd web && bun run test src/lib/api/workspaceSocket.test.ts
```

Rules of thumb:

- Read the index row, one spec section, and at most one design record before
  acting. Expand only when the answer is still ambiguous.
- Do not bulk-read `docs/`, all specs, or all tests.
- If the index and a spec disagree, the spec wins; fix the index in your change.
- If no spec owns the behavior, treat this as a specification gap (see the gap
  register in `docs/specs/README.md`); read the nearest test to infer the
  current contract, then write the spec as part of the change.
- If two specs conflict or the product intent is genuinely ambiguous, stop and
  ask; record the answer in the owning spec instead of choosing silently.

## Top-down: intent to code

Use this when the question is "what should happen?" or "where is this defined?".

1. Find the capability in the product spec capability table.
2. If the row points to `this spec`, read the matching requirement section in
   `product.spec.md`. Otherwise follow its link to the owning feature spec and
   confirm the row in `docs/specs/README.md`.
3. `rg` the requirement prefix, read that section, and note its acceptance
   criteria.
4. Open the listed code anchor (spec header or index row) and the cited test.
5. If the question is "why", read the linked design record before proposing a
   change.

Example: *"What happens when a member opens sharing offline?"* → product
capability **Sharing** → `ShareDialog.spec.md` → `FR-SHARE-027`,
`FR-SHARE-036` → `ShareDialog.test.ts` and `workspaceSocket.test.ts`.

## Bottom-up: code to intent

Use this when the question is "what contract must I preserve?" or "why does this
exist?".

1. Find the touched path in the **code anchor map** in `docs/specs/README.md`.
2. Read the owning spec's requirements and acceptance criteria.
3. For rationale or invariants, follow the design link in the same row.
4. If the path is not mapped, search the specs and design records for the
   module name; if still absent, use the gap register. Do not invent intent.

Example: *"I am changing outbox replay in `workspaceQueue.ts`."* → index row
**`workspaceSocket.ts` / `workspaceQueue.ts`** → relation transport
(`workspaceSocket.spec.md`) `FR-REL-035`–`FR-REL-036` → design record
**DR-0005 Offline consistency** → run `workspaceSocket.test.ts`.

## Question router

| Question | First stop | Then |
| --- | --- | --- |
| What is the product supposed to do? | `docs/specs/product.spec.md` | Capability row → feature spec |
| What exactly must this feature do? | Owning `*.spec.md` | Acceptance criteria → tests |
| Why was this built this way? | `docs/design/README.md` | Matching design record |
| What breaks if I change this file? | Code anchor map | Owning spec + cited tests |
| Is this behavior specified at all? | Gap register | Nearest test; write the missing spec |
| Can I add a permission/relation? | `FR-ACCESS` in product spec | DR-0003; `crates/planrs-auth/tests/rebac.rs` |
| How do I verify? | Spec acceptance criteria | `make spec-check`; narrow test target |

## Before you code

- Identify the owning spec and requirement IDs in your plan.
- If no requirement covers the change, write a `proposed` spec and confirm the
  behavior before implementing; do not infer product intent from code alone.
- Decide whether a design record is required; if yes, draft it first.
- Note the tests that will prove the change and how to run them.
- Confirm the current behavior by reading the test, not by guessing from a
  README summary.

## Definition of done

- [ ] Owning spec updated with stable requirement IDs (or a new spec + index row).
- [ ] Tests added/updated, tagged with the requirement ID where practical.
- [ ] Spec status/date and code anchors accurate.
- [ ] Design record added or superseded if a cross-cutting decision changed.
- [ ] `docs/specs/README.md` and link targets updated.
- [ ] `make spec-check` passes.
- [ ] Narrow behavior tests pass; `make check` passes before merge.

## Repository notes

- Rust workspace: server, `crates/authz` (generic ReBAC), `crates/planrs-auth`
  (planrs access model), `crates/planrs-local-graphql` (offline schema), and the
  WASM core.
- Web: Vite + Svelte 5 + TypeScript under `web/`. Use `@/` for cross-directory
  imports and relative imports within a directory.
- Behavior changes usually need both server and local/WASM parity. Check the
  owning spec's compatibility requirements before changing one side.
- Run commands from the repository root unless a spec says otherwise.
