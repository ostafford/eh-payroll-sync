-- Migration 0014: unlinked_user, people the link stage flagged as maybe already
-- in EH and saved without a link or a "New hire" (#264).
--
-- decision 'undecided': nobody decided, so the sync holds them on approval
-- instead of creating them. 'dont_link': the admin said not to link them. The
-- sync ignores it; it's kept so the next save doesn't take them as undecided.
--
-- A table of its own, not a kind of pending_link row: a pending_link row with
-- no EH id means "New hire" to the Worker still running until the deploy, so
-- it would create them. Only adds a table, which that Worker never reads.
-- Connecteam ids, the choice and times only (ADR-0001).

CREATE TABLE unlinked_user (
  ct_user_id  INTEGER PRIMARY KEY,
  decision    TEXT NOT NULL CHECK (decision IN ('undecided', 'dont_link')),
  saved_at    INTEGER NOT NULL
);
