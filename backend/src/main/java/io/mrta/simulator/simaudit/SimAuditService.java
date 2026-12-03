package io.mrta.simulator.simaudit;

import io.mrta.simulator.common.ids.Ids;
import io.mrta.simulator.simidentity.SimActor;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;

/** Legacy logAudit(): every simulated mutation leaves an audit event in its own environment. */
@Service
public class SimAuditService {

    private final AuditEventRepository events;

    public SimAuditService(AuditEventRepository events) {
        this.events = events;
    }

    /** Joins the caller's transaction, so the audit row commits or rolls back with the change. */
    @Transactional
    public void log(SimActor actor, String action, String targetType, String targetId, String details, boolean success,
            String relatedId) {
        events.save(new AuditEvent(actor.environmentId(), Ids.newId(), actor.id(), actor.displayName(), action, targetType,
                targetId, details, success, relatedId));
    }

    /** For records that must survive the request failing (permission denials). */
    @Transactional(propagation = Propagation.REQUIRES_NEW)
    public void logIndependently(SimActor actor, String action, String targetType, String targetId, String details,
            boolean success, String relatedId) {
        log(actor, action, targetType, targetId, details, success, relatedId);
    }

    /** A successful action with a related record (legacy logAudit({ relatedId })). */
    public void related(SimActor actor, String action, String targetType, String targetId, String relatedId, String details) {
        log(actor, action, targetType, targetId, details, true, relatedId);
    }

    public void log(SimActor actor, String action, String targetType, String targetId, String details) {
        log(actor, action, targetType, targetId, details, true, null);
    }
}
