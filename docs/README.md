# Documentation map

planrs keeps intent close to code. Use this map to load the smallest document
that answers the question.

| Layer | Location | Answers |
| --- | --- | --- |
| Agent workflow | [`AGENTS.md`](../AGENTS.md) | Non-negotiable rules, scoped gates, and entry map |
| Agent workspace runbook | [`agents/workspace-workflow.md`](agents/workspace-workflow.md) | Worktrees, multi-session isolation, specialized reviewers, spec queries, telemetry, merge queue, and Definition of Done |
| Agent browser testing | [`agents/frontend-browser-testing.md`](agents/frontend-browser-testing.md) | How to run the app, drive it with a browser tool or Playwright, and avoid editor-mode traps |
| Product requirements | [`specs/product.spec.md`](specs/product.spec.md) | Who uses the product, what it must do, cross-cutting rules |
| Spec index and ID registry | [`specs/README.md`](specs/README.md) | Which spec owns an area, requirement prefixes, code anchors, verification |
| Feature specifications | `*.spec.md` next to the code | Exact observable behavior for one feature |
| Design records | [`design/`](design/) | Why a cross-cutting choice was made and what it costs |
| Operator docs | [`../README.md`](../README.md), [`../web/README.md`](../web/README.md) | Running, building, configuring, and checking the app |

## Where new documentation goes

- **Feature behavior** → `<module>.spec.md` beside the implementation, using
  [`specs/template.md`](specs/template.md). Register it in the index.
- **Cross-cutting behavior** (actors, access, sync, deployment) →
  [`specs/product.spec.md`](specs/product.spec.md) or a new spec under
  `docs/specs/` if it outgrows the product spec.
- **A decision with tradeoffs** → a numbered record in [`design/`](design/)
  using [`design/template.md`](design/template.md). Register it in the design
  index.
- **How to run or configure** → the README that owns the area, not a spec.

## Specification lifecycle

| Status | Meaning |
| --- | --- |
| `draft` | Incomplete; useful for discussion, not authoritative |
| `proposed` | Ready for review; no implementation commitment yet |
| `accepted` | Agreed and authoritative; implementation may be partial |
| `implemented` | Accepted and backed by passing acceptance tests |
| `superseded by <path>` | Replaced; kept for history |

Status is separate from code state. If code and an accepted/implemented spec
disagree, the spec is authoritative until it is deliberately changed; drift is a
bug. Update the status date whenever the status changes.

A requirement proposed inside an accepted or implemented spec carries its own
status: `(proposed, DR-NNNN)` right after its ID, under a heading that ends in
the same words. It is not authoritative until accepted, and existing
requirements it would change stay as they are until then; the section names
them. Its acceptance criteria name the tests to come. Accepting it removes the
marker and updates the requirements it changes in the same commit.

## Writing rules

- Requirements use stable IDs (`FR-<AREA>-<NNN>`, `NFR-<AREA>-<NNN>`) and the
  word **shall**. One bullet, one observable behavior.
- State the trigger and the outcome. Avoid naming functions or files in the
  requirement itself; use the spec's implementation notes and acceptance
  criteria for anchors.
- Link, do not duplicate. A spec may depend on another spec; repeat only the
  minimum context needed to read it alone.
- Record open questions explicitly. Do not hide ambiguity in prose.
- Keep feature specs small enough to read in one sitting. Split by capability
  when a spec passes roughly 150 lines.

Run `make spec-check` to validate IDs, index coverage, and relative links.
