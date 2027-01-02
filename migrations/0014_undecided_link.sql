-- Migration 0014: undecided_link, people left undecided in the link stage (#264).
--
-- Someone the link stage flagged as maybe already in EH, saved without a
-- decision. The sync holds them on approval instead of creating them. The row
-- goes once the admin links them, marks them a new hire or says not to link.
--
-- A table of its own, not a kind of pending_link row: a pending_link row with
-- no EH id means "New hire" to the Worker still running until the deploy, so
-- it would create them. Only adds a table, which that Worker never reads.
-- Connecteam ids and times only (ADR-0001).

CREATE TABLE undecided_link (
  ct_user_id  INTEGER PRIMARY KEY,
  left_at     INTEGER NOT NULL
);
