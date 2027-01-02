-- Migration 0016: link_answer, the link stage's answers saved as each is given (#311).
--
-- They bring the admin back to where they stopped. Nothing acts on them until
-- the stage is finished, which puts them on the Link list (pending_link) and
-- empties this table. Kept apart from pending_link, because the sweep acts on
-- a row there within a minute, and the admin may still undo the answer.
--
-- use_connecteam is a JSON list of detail names. Connecteam and EH ids, the
-- choice and times only, never a detail's value (ADR-0001). Only adds a table,
-- which the Worker still running until the deploy never reads.

CREATE TABLE link_answer (
  ct_user_id              INTEGER PRIMARY KEY,
  answer                  TEXT NOT NULL CHECK (answer IN ('link', 'new_hire', 'dont_link')),
  eh_employee_id          TEXT,
  external_id_to_replace  TEXT,
  use_connecteam          TEXT,
  saved_at                INTEGER NOT NULL
);
