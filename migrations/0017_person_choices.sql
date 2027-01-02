-- Migration 0017: what the admin chose for one person (#312, ADR-0021).
--
-- unlinked_from: someone whose link the admin took off, and the EH employee
-- they were linked to. The sync sends nothing for them until they're linked
-- again or marked a new hire, and the row goes once that has happened.
--
-- not_included: someone the admin left out of the sync. ended_at is set when
-- the admin includes them again: the sweep then queues them once and deletes
-- the row.
--
-- Only adds tables, so it's safe on a live database: the Worker still
-- running until the deploy never reads them, and nothing writes them before
-- the admin first runs `npm run person`. Ids and times only (ADR-0001).

CREATE TABLE unlinked_from (
  ct_user_id      INTEGER PRIMARY KEY,
  eh_employee_id  TEXT NOT NULL,
  unlinked_at     INTEGER NOT NULL
);

CREATE TABLE not_included (
  ct_user_id  INTEGER PRIMARY KEY,
  saved_at    INTEGER NOT NULL,
  ended_at    INTEGER
);
