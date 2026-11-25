-- Document properties moved out of the shaped sections into a reserved Yrs
-- root map, and the json section type was removed. Existing snapshots declare
-- `properties` as a json section, so clear the document graph. Accounts and
-- sessions are kept; the web client recreates its starter workspace on the
-- next load.
DELETE FROM document_updates;
DELETE FROM documents;
DELETE FROM access_relations;
