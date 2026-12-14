CREATE TABLE IF NOT EXISTS documents (
    id TEXT PRIMARY KEY,
    created_at TEXT,
    updated_at TEXT,
    deleted_at TEXT,
    deleted_by TEXT,
    properties TEXT
);

CREATE TABLE IF NOT EXISTS relations (
    key TEXT PRIMARY KEY,
    subject_id TEXT,
    object_type TEXT,
    object_id TEXT,
    relation TEXT
);

CREATE TABLE IF NOT EXISTS uploaded_blobs (
    id TEXT PRIMARY KEY,
    owner_id TEXT,
    name TEXT,
    media_type TEXT,
    size INT,
    sha256 TEXT,
    created_at TEXT,
    width INT,
    height INT
);

CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    username TEXT,
    groups_json TEXT,
    first_name TEXT,
    last_name TEXT,
    avatar_url TEXT
);

CREATE TABLE IF NOT EXISTS groups (
    name TEXT PRIMARY KEY,
    builtin TEXT
);

CREATE TABLE IF NOT EXISTS singleton_cache (
    key TEXT PRIMARY KEY,
    payload TEXT
);

CREATE TABLE IF NOT EXISTS document_automations (
    document_id TEXT PRIMARY KEY,
    payload TEXT
);

CREATE TABLE IF NOT EXISTS document_activities (
    document_id TEXT PRIMARY KEY,
    payload TEXT
);

CREATE TABLE IF NOT EXISTS user_activity_pages (
    key TEXT PRIMARY KEY,
    user_id TEXT,
    cursor_key TEXT,
    payload TEXT
);

CREATE TABLE IF NOT EXISTS user_document_pages (
    key TEXT PRIMARY KEY,
    user_id TEXT,
    cursor_key TEXT,
    payload TEXT
);
