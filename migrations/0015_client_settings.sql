-- Migration 0015: client_settings, this client's own settings (#305, ADR-0019):
-- the field map ('field_map'), the field check's choices ('field_picks') and the
-- Leave type mapping ('leave_types'), each as JSON.
--
-- Once one has been saved, sync_meta holds 'saved_<key>_at', so a row that
-- goes missing later stops the sync instead of passing for one never saved.
--
-- Only adds a table, so it's safe on a live database: the Worker still
-- running until the deploy never reads it. Field names, ids and answer wording
-- only, never anything about a person (ADR-0001).

CREATE TABLE client_settings (
  key       TEXT PRIMARY KEY,
  value     TEXT NOT NULL,
  saved_at  INTEGER NOT NULL
);
