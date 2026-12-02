# DR-0043: A column type change rewrites the table's row documents or unlinks the column

Status: accepted (2026-12-02)

## Context

A table column reads one property of each row's document: the table block
stores, for every cell, the document and property it is linked to
(`cells["row|column"] = { $ref, path }`), and a new row or a new column links
each cell to the row's own page (`FR-TABLE-020`, `FR-TABLE-067`). Until now a
change of column type only changed `column.type`. Values already stored kept
their old type and were read as the new one cell by cell when edited
(`FR-TABLE-029`, `FR-TABLE-030`), so a column could show a mix of types for as
long as nobody touched its cells.

The product owner asked for three explicit choices when a column changes type
(`FR-TABLE-070`–`FR-TABLE-081`) and decided:

- convert the values where possible, with the values that cannot be read as
  the new type becoming empty;
- start every row with an empty value of the new type, adding the property
  where it is missing;
- unlink every row from the column, leaving values on the documents, after
  which a cell is linked by hand before it takes a value;
- only documents made for the table are rewritten, never pages of their own
  that a row points at;
- no fourth "keep the values" choice.

The table block does not store a property name per column. The property a
cell is linked to is derived from the links the column's other rows already
have, or else from the column name (`tableColumnBindingPath`). Once every link
is gone, that rule would link the next cell straight back to the property that
still holds the old value. So an unlinked column has to be recorded somewhere.

## Decision

- **Unlinked flag.** A column whose rows were unlinked carries
  `"unlinked": true` in the table block's column config (`TableColumnConfig`).
  The flag is optional and only ever `true`; a column without it behaves as
  before. While it is set, the column's cells are linked by hand through the
  cell link panel, as a reference column's are (`FR-TABLE-075`,
  `FR-TABLE-076`), and a new row does not link its cell of that column
  (`FR-TABLE-077`). `Start empty` removes the flag (`FR-TABLE-078`). Linking
  by hand stays limited to reference columns and unlinked columns
  (`tableColumnLinksByHand`). An unlinked column's cell reads a property,
  never the page alone (`FR-TABLE-083`), and a writer sees a cell still to be
  linked marked as such (`FR-TABLE-082`).
- **Rewriting values on the client.** The writer's browser makes the change.
  It saves the table block first, with the new type and, for `Start empty`
  and `Unlink rows`, the new cell links. Then it writes the value of each row
  document through that document's own CRDT socket, which is the path a cell
  edit takes. The documents are written a few at a time. Each one is changed
  separately: there is no transaction across documents. A document that
  cannot be written is left as it is and counted, and the writer is told how
  many were skipped (`FR-TABLE-081`). A rewrite stops when the column's type
  changes again, when the change is undone, or when the column is removed
  (`FR-TABLE-084`). A change made on this device bumps a per-column counter,
  which stops the earlier rewrite at once; a change that fails to save gives
  the counter back. Otherwise the open table decides: the rewrite stops when
  the column is gone, or when it shows any type but the new one after it has
  shown the new one. Until it has, the old type still counts, because the
  table can lag behind the save. On a page that is no longer open, the
  rewrite carries on.
- **Which documents.** Only a row document made for this table is rewritten:
  one whose `source` names the table block (DR-0023). The client checks
  `source` again against the document snapshot it loads before writing. A
  row whose document the client has not read yet is tried as well, and that
  check decides whether it is written; `Start empty` links such a row's cell
  only once the check has passed. A document the check turns away is left
  alone and not counted as a failure. A
  title is never rewritten, and neither is a property of a page of its own or
  of another page that a cell is linked to (`FR-TABLE-079`).
- **Conversion rules.** A value is converted the way an edited cell reads it
  (`tableCellValueForColumn`). Where it reports a mismatch, the value becomes
  the new type's empty value (`defaultTablePropertyValue`). Conversion is not
  offered between types that never convert: lists and dictionaries to or from
  other types, and references and users to or from any other type
  (`FR-TABLE-072`).

## Consequences

- **Positive** — After `Convert values` or `Start empty`, the row documents
  made for a table hold values of the column's type, so the mismatch mark
  (`FR-TABLE-030`) is left only on cells that read another page. `Unlink rows`
  keeps old values intact on the documents and still lets the column take new
  ones.
- **Negative** — The rewrite is not atomic. A failure part-way leaves some rows
  converted and some not; the remaining ones are read as the new type as
  before. Undo does not restore rewritten values. A client that predates the
  flag drops it when it saves that column's dialog, which makes the column an
  ordinary one again. That is harmless, because its next cell is then linked
  to the row's own page, as it was before this change.
- **Invariants** — Only documents whose `source` is the table block are
  written by a type change. A column is linked by hand only when it is a
  reference column or carries `unlinked`. The server keeps treating the table
  block as opaque JSON; this record adds no server or local GraphQL
  behavior.
- **Follow-up** — None known.

## Alternatives considered

- **A stored property name per column** — This would let an unlinked column
  link new cells to a fresh property automatically. The product owner chose
  linking by hand instead, so no property name is stored.
- **Keeping values that cannot be converted, marked** — The product owner
  preferred every rewritten row to hold the new type.
- **Rewriting pages of their own too** — A page of its own can be shown by
  several tables and views. Changing its property because one table's column
  changed would surprise the people who use it elsewhere.
- **A server endpoint that rewrites many documents in one request** — This
  would need a new protocol and its local GraphQL counterpart (`NFR-COMPAT`).
  The per-document CRDT write already exists, is what a cell edit uses, and
  keeps the change in the document history.

## Code anchors

- `web/src/lib/table/tableCells.ts` — `tableColumnTypeConvertible`,
  `tableColumnConvertedValue`, `tableColumnTypeChangeChoices`,
  `tableColumnTypeChangePlan`, `tableColumnLinksByHand`,
  `tableCellNeedsLink`, `tableRowBinding`.
- `web/src/lib/app/cellSetup.svelte.ts` — linking an unlinked column's cell.
- `web/src/lib/app/tableColumns.svelte.ts` — `saveTableColumn` applies the
  choice and rewrites the row documents.
- `web/src/lib/models/types.ts` — `TableColumnConfig.unlinked`.
- `web/src/lib/table/tableCells.test.ts`,
  `web/src/lib/app/tableColumns.svelte.test.ts`,
  `web/src/lib/app/cellSetup.svelte.test.ts` — the evidence.
