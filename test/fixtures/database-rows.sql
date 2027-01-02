-- Made-up rows for every table, as a client's database might hold them: nulls,
-- and two rows alike wherever nothing forbids it. `npm run check-migrations`
-- applies new migrations on top of them. A new table needs rows here too.
INSERT INTO employee_map (ct_user_id, eh_employee_id, last_synced_ts, failure_cycle_count, updated_at, last_payload_hash, last_outcome, linked_at, baseline, external_id) VALUES
  (1001, '501', 1, 0, 1, 'hash', 'ok', 1, '{}', 'same'),
  (1002, '501', 1, 0, 1, 'hash', 'ok', 1, '{}', 'same'),
  (1003, NULL, NULL, 2, 1, NULL, NULL, NULL, NULL, NULL);
INSERT INTO onboarding_state VALUES (1, 1001, 'completed', 0, 1), (2, 1001, 'in_progress', 1, 1);
INSERT INTO sync_log (ct_user_id, at, outcome, detail) VALUES (1001, 1, 'ok', NULL), (1001, 1, 'ok', NULL);
INSERT INTO sync_meta VALUES ('enqueued_total', 3, 1), ('saved_field_map_at', 1, 1);
INSERT INTO pending_link (ct_user_id, eh_employee_id, confirmed_at, queued_at, baseline, external_id_to_replace) VALUES
  (1004, '504', 1, 1, '{}', 'old'), (1005, NULL, 1, NULL, NULL, NULL);
INSERT INTO notice_rollup VALUES ('link', 1001, 1, 0, NULL), ('link', 1002, 1, 1, 1);
INSERT INTO leave_person VALUES (1001, 1, 'ok', NULL), (1002, 1, 'ok', 1);
INSERT INTO leave_alert VALUES ('a', 1), ('b', 1);
INSERT INTO link_trial VALUES (1004, 1), (1005, 1);
INSERT INTO archived_user VALUES (1006, 1), (1007, 1);
INSERT INTO unlinked_user VALUES (1008, 'undecided', 1), (1009, 'dont_link', 1);
INSERT INTO client_settings VALUES ('field_map', '{}', 1), ('leave_types', '{}', 1);
INSERT INTO link_answer VALUES (1010, 'link', '510', '', '["bank"]', 1), (1011, 'new_hire', NULL, NULL, NULL, 1);
INSERT INTO unlinked_from VALUES (1012, '512', 1), (1013, '512', 1);
INSERT INTO not_included VALUES (1014, 1, NULL), (1015, 1, 2);
