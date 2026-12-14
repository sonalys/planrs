CREATE TABLE IF NOT EXISTS document_search_index (
    document_id TEXT PRIMARY KEY,
    title_text TEXT,
    offline_available INT
);

CREATE TABLE IF NOT EXISTS document_search_chunks (
    key TEXT PRIMARY KEY,
    document_id TEXT,
    chunk_key TEXT,
    chunk_text TEXT
);
