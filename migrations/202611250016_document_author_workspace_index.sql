-- "Created" lists always filter to workspace-indexed pages. Without a
-- matching partial index, a member who created many table rows or checklist
-- items makes the chronological scan walk all of them before finding pages.
-- Match the query predicate exactly so the planner can skip those rows.

CREATE INDEX IF NOT EXISTS documents_author_workspace_created_idx
    ON documents (author_id, created_at DESC, id DESC)
    WHERE author_id IS NOT NULL
      AND deleted_at IS NULL
      AND properties->>'content_type' = 'page'
      AND properties ? 'folder';

-- Superseded by the partial index above.
DROP INDEX IF EXISTS documents_author_created_idx;
