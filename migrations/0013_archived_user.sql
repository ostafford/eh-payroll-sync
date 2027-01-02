-- Migration 0013: archived_user, people the sync found archived in Connecteam (#263).
--
-- A job whose person Connecteam no longer returns (archived or deleted) adds
-- them here, so the daily recheck doesn't spend a Held slot on them and the
-- Link list counts leave them out. The row goes once Connecteam returns them
-- again. Their employee_map and pending_link rows are never touched.
--
-- Only adds a table, so it's safe on a live database: the Worker still
-- running until the deploy never reads it. Connecteam ids only (ADR-0001).

CREATE TABLE archived_user (
  ct_user_id  INTEGER PRIMARY KEY,
  found_at    INTEGER NOT NULL
);
