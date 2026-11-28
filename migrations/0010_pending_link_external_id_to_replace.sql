-- Migration 0010: pending_link.external_id_to_replace (#226).
--
-- Set when the admin chose "Link and replace External ID" in the link stage:
-- the EH External ID they saw then. At approval EH's External ID is replaced
-- with the Payroll ID only if EH still holds this value and a Pre-create
-- check key agrees; otherwise the link is blocked. NULL: EH's External ID is
-- kept, so a different one blocks, as before.

ALTER TABLE pending_link ADD COLUMN external_id_to_replace TEXT;
