package io.mrta.simulator.simaudit;

import io.mrta.simulator.common.tenancy.EnvScopedEntity;
import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Table;
import java.time.Instant;
import java.util.UUID;

/** One entry in a simulated organization's audit log (legacy {@code AuditEvent}). */
@Entity
@Table(name = "audit_event")
public class AuditEvent extends EnvScopedEntity {

    @Column(nullable = false)
    private Instant timestamp;

    @Column(name = "actor_id")
    private String actorId;

    @Column(name = "actor_name", nullable = false)
    private String actorName;

    @Column(nullable = false)
    private String action;

    @Column(name = "target_type", nullable = false)
    private String targetType;

    @Column(name = "target_id")
    private String targetId;

    private String details;

    @Column(nullable = false)
    private boolean success;

    @Column(name = "related_id")
    private String relatedId;

    protected AuditEvent() {
    }

    public AuditEvent(UUID environmentId, String id, String actorId, String actorName, String action, String targetType,
            String targetId, String details, boolean success, String relatedId) {
        super(environmentId, id);
        this.timestamp = Instant.now();
        this.actorId = actorId;
        this.actorName = actorName;
        this.action = action;
        this.targetType = targetType;
        this.targetId = targetId;
        this.details = details;
        this.success = success;
        this.relatedId = relatedId;
    }

    public Instant getTimestamp() {
        return timestamp;
    }

    public String getActorId() {
        return actorId;
    }

    public String getActorName() {
        return actorName;
    }

    public String getAction() {
        return action;
    }

    public String getTargetType() {
        return targetType;
    }

    public String getTargetId() {
        return targetId;
    }

    public String getDetails() {
        return details;
    }

    public boolean isSuccess() {
        return success;
    }

    public String getRelatedId() {
        return relatedId;
    }

    /** A backdated record (a scenario's history: "temporary access expired yesterday"). */
    public AuditEvent withTimestamp(Instant value) {
        this.timestamp = value;
        return this;
    }
}
