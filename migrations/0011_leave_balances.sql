-- Migration 0011: storage for leave balances (ADR-0017).
--
-- leave_person: when each person's balances were last refreshed and how it
-- went. zeroed_at is set once their balances were set to 0 after their last
-- day, so that happens once; it's cleared if their end date goes away.
--
-- leave_alert: what the leave module has alerted, so it isn't repeated.
--
-- IDs, times and outcomes only, never hours or a balance (ADR-0001). Both
-- tables stay empty while leave is off, and onboarding never reads them.

CREATE TABLE leave_person (
  ct_user_id    INTEGER PRIMARY KEY,
  refreshed_at  INTEGER NOT NULL,
  result        TEXT    NOT NULL,
  zeroed_at     INTEGER
);

CREATE TABLE leave_alert (
  alert_key   TEXT PRIMARY KEY,
  alerted_at  INTEGER NOT NULL
);
