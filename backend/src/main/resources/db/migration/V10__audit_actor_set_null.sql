-- Legacy Prisma: AuditEvent.actor is an optional relation, so its default onDelete is SetNull. Deleting a
-- login (a portal account) keeps its audit history with actorId cleared; it must not be blocked.
ALTER TABLE audit_event DROP CONSTRAINT audit_event_environment_id_actor_id_fkey;
ALTER TABLE audit_event ADD CONSTRAINT audit_event_environment_id_actor_id_fkey FOREIGN KEY (environment_id, actor_id)
    REFERENCES sim_operator (environment_id, id) ON DELETE SET NULL (actor_id) DEFERRABLE INITIALLY DEFERRED;
