-- Migration 0012: link_trial, the trial pairs of the link stage (#258, ADR-0018).
--
-- The up-to-5 confirmed pairs that may link before the admin releases the
-- rest. When linking was started and released is in sync_meta
-- (linking_started_at, linking_released_at); neither is written here, so an
-- updated deployment is at "not started" and links nobody by itself.
--
-- after_log_id is the newest sync_log id when the trial started: a blocked
-- link counts toward the trial only if its audit row came after it.
--
-- Only adds a table, so it's safe on a live database: the Worker still
-- running until the deploy never reads it. Connecteam ids only (ADR-0001).

CREATE TABLE link_trial (
  ct_user_id    INTEGER PRIMARY KEY,
  after_log_id  INTEGER NOT NULL
);
