-- Audit immutability (Phase 5D). ADDITIVE ONLY: one trigger function and three triggers on "platform_audit_events". No table, column, index or row is changed, and no
-- existing row is read. After this migration the database itself REFUSES to UPDATE or DELETE an audit row and to TRUNCATE the table, whatever the SQL (including an
-- application bug or an SQL-injection): INSERT and SELECT are unaffected, so the audit writer and the audit-log API keep working.
--
-- WHAT THIS PROTECTS AGAINST: application code, a compromised application session, and ad-hoc SQL run by the application's role. It does NOT protect against a role
-- that can change the table itself: the table owner (on a managed database the application usually connects as the owner) can run ALTER TABLE ... DISABLE TRIGGER
-- or DROP TRIGGER, and a superuser can bypass triggers with session_replication_role = replica. Closing that gap needs a database role split (a migration/owner role
-- that owns the table and an application role that only has INSERT and SELECT); that is environment-specific, so it is documented in docs/owner-security-operations.md
-- and deliberately not performed here (revoking a privilege from the owner of a table does not stop the owner granting it back).
--
-- DEPLOYMENT ORDER: apply after 20261209090000. Applying it needs no downtime; it takes a brief ACCESS EXCLUSIVE lock on "platform_audit_events" to add the triggers.
-- Old application code keeps working: it only inserts and reads audit rows.
--
-- OPERATIONAL IMPLICATIONS: (1) audit rows can no longer be corrected or purged by the application; a legitimate purge (a retention policy, a legal erasure request)
-- must be a deliberate DBA action: DROP the three triggers (or DISABLE them) inside a reviewed maintenance window, delete, and re-create them (the statements are below).
-- (2) Tests and tooling that deleted audit rows to clean up must stop doing so (the disposable test database is reset instead).
-- (3) Deleting a school or an owner does not touch audit rows (the table has no foreign keys, by design), so those deletions keep working.
--
-- ROLLBACK (roll the application back first only if it depends on immutability; the application itself does not need the triggers to function):
--   DROP TRIGGER "platform_audit_events_no_update"   ON "platform_audit_events";
--   DROP TRIGGER "platform_audit_events_no_delete"   ON "platform_audit_events";
--   DROP TRIGGER "platform_audit_events_no_truncate" ON "platform_audit_events";
--   DROP FUNCTION "platform_audit_events_reject_change"();
--   DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261210090000_make_platform_audit_events_append_only';   -- only if the history must also be rewound
-- Rollback removes the protection; it never changes or loses an audit row.

-- The function only raises; it reads and writes nothing, and the message names the operation, never a row value.
CREATE OR REPLACE FUNCTION "platform_audit_events_reject_change"() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'platform_audit_events is append-only: % is not allowed', TG_OP
    USING ERRCODE = 'insufficient_privilege'; -- SQLSTATE 42501: "this operation is not allowed" (23001 restrict_violation would be reported by Prisma as a foreign-key error, P2003)
END;
$$;

-- CreateTrigger
CREATE TRIGGER "platform_audit_events_no_update"
  BEFORE UPDATE ON "platform_audit_events"
  FOR EACH ROW EXECUTE FUNCTION "platform_audit_events_reject_change"();

-- CreateTrigger
CREATE TRIGGER "platform_audit_events_no_delete"
  BEFORE DELETE ON "platform_audit_events"
  FOR EACH ROW EXECUTE FUNCTION "platform_audit_events_reject_change"();

-- CreateTrigger (TRUNCATE does not fire row-level triggers: it needs its own statement-level one)
CREATE TRIGGER "platform_audit_events_no_truncate"
  BEFORE TRUNCATE ON "platform_audit_events"
  FOR EACH STATEMENT EXECUTE FUNCTION "platform_audit_events_reject_change"();
