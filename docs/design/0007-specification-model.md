# DR-0007: Specification and verification model

Status: accepted (2026-11-28)

## Context

Behavior used to be documented mostly in test-module comments and README
paragraphs. That made behavior hard to query top-down, let requirements drift
from tests, and forced agents to read large files to answer small questions.
The repository already had five co-located `*.spec.md` files with stable `FR-*`
IDs, so the goal was to generalize that convention rather than introduce a
second documentation system.

## Decision

Use four layers:

1. **Product spec** (`docs/specs/product.spec.md`) for actors, cross-cutting
   requirements, and the capability map.
2. **Co-located feature specs** (`<module>.spec.md`) for exact observable
   behavior. Feature specs stay next to the code they govern.
3. **Design records** (`docs/design/NNNN-*.md`) for decisions, tradeoffs,
   invariants, and alternatives. They explain why, not what.
4. **Tests** as executable acceptance evidence. Tests are tagged with the
   requirement ID where practical, and the spec's acceptance criteria name the
   test files.

`docs/specs/README.md` is the token-efficient index: requirement prefixes, spec
registry, code-anchor map, and gap register. A small `make spec-check` gate
validates ID shape and uniqueness, index coverage, and relative links.

Requirement IDs are stable and never renumbered. Feature specs are authoritative
until deliberately changed; if code and an accepted/implemented spec disagree,
the drift is a bug. Missing specs are tracked in the gap register instead of
being silently treated as specified.

## Consequences

- **Positive** — top-down questions stop at one index row plus one spec section;
  bottom-up questions start from the code-anchor map; rationale survives design
  records; CI catches duplicate IDs and broken index links; tests remain the
  proof rather than prose claims.
- **Negative** — behavior changes require documentation work in the same
  commit; the index must be maintained; existing areas without specs remain
  gaps; test tagging is manual and currently inconsistent.
- **Invariants** — IDs are unique and stable (`AGENTS.md`); every spec file is
  registered; every requirement has an owner spec; a design record is added
  before a cross-cutting decision changes.
- **Follow-up** — backfill the highest-value gap specs first (WebSocket,
  editor, offline storage, repository). Tag existing tests incrementally when
  touching them; do not mass-retrofit in an unrelated change.

## Alternatives considered

- **Keep tests as the only specification** — rejected: tests are hard to query
  for intent, and a passing test does not explain which behavior is contractual.
- **One monolithic specification** — rejected: every question would load the
  whole document and merge unrelated review contexts.
- **External requirements tool** — rejected: another source of truth, another
  login, and no code review alongside the implementation.
- **Specs only in `docs/`** — rejected: co-location keeps ownership obvious and
  lets reviewers see behavior and code in one diff.

## Code anchors

- `AGENTS.md` — top-down, bottom-up, and verification workflows.
- `docs/specs/README.md` — registry, prefixes, code anchors, gap register.
- `docs/specs/template.md`, `docs/design/template.md` — authoring templates.
- `scripts/check-specs.sh`, `make spec-check` — automated documentation gate.
