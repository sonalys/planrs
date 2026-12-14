CREATE TABLE IF NOT EXISTS user_favorites (
    key TEXT PRIMARY KEY,
    target_type TEXT,
    target_id TEXT,
    position INT
);

CREATE TABLE IF NOT EXISTS user_view_preferences (
    scope_key TEXT PRIMARY KEY,
    view_mode TEXT,
    sort_by TEXT,
    sort_dir TEXT,
    group_by TEXT
);
