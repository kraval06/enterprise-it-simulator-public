package io.mrta.simulator.environments;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.EnumType;
import jakarta.persistence.Enumerated;
import jakarta.persistence.Id;
import jakarta.persistence.Table;
import jakarta.persistence.Version;
import java.time.Instant;
import java.util.UUID;

/** One private simulated enterprise. Everything environment-scoped references its id. */
@Entity
@Table(name = "training_environment")
public class TrainingEnvironment {

    @Id
    private UUID id;

    @Enumerated(EnumType.STRING)
    @Column(nullable = false)
    private EnvironmentKind kind;

    @Column(name = "owner_account_id")
    private UUID ownerAccountId;

    @Column(nullable = false)
    private String name;

    @Enumerated(EnumType.STRING)
    @Column(nullable = false)
    private EnvironmentStatus status;

    @Column(name = "template_id")
    private UUID templateId;

    @Column(nullable = false)
    private long epoch;

    @Column(name = "provisioning_step")
    private String provisioningStep;

    @Column(name = "provisioning_error")
    private String provisioningError;

    @Column(name = "last_activity_at", nullable = false)
    private Instant lastActivityAt;

    @Column(name = "created_at", nullable = false, updatable = false)
    private Instant createdAt;

    @Column(name = "updated_at", nullable = false)
    private Instant updatedAt;

    @Version
    private long version;

    protected TrainingEnvironment() {
    }

    public TrainingEnvironment(EnvironmentKind kind, UUID ownerAccountId, String name) {
        this.id = UUID.randomUUID();
        this.kind = kind;
        this.ownerAccountId = ownerAccountId;
        this.name = name;
        this.status = EnvironmentStatus.PROVISIONING;
        this.provisioningStep = "CREATED";
        this.createdAt = Instant.now();
        this.updatedAt = createdAt;
        this.lastActivityAt = createdAt;
    }

    public boolean isOwnedBy(UUID accountId) {
        return ownerAccountId != null && ownerAccountId.equals(accountId);
    }

    void markStep(String step) {
        this.provisioningStep = step;
        this.updatedAt = Instant.now();
    }

    void markReady(UUID templateId) {
        this.templateId = templateId;
        this.status = EnvironmentStatus.READY;
        this.provisioningStep = "READY";
        this.provisioningError = null;
        this.updatedAt = Instant.now();
    }

    void markFailed(String error) {
        this.status = EnvironmentStatus.FAILED;
        this.provisioningError = error;
        this.updatedAt = Instant.now();
    }

    void retryProvisioning() {
        this.status = EnvironmentStatus.PROVISIONING;
        this.provisioningError = null;
        this.updatedAt = Instant.now();
    }

    /** Fences out in-flight background work after a restore or reset (D4). */
    public void bumpEpoch() {
        this.epoch++;
        this.updatedAt = Instant.now();
    }

    public void touch(Instant now) {
        this.lastActivityAt = now;
    }

    public UUID getId() {
        return id;
    }

    public EnvironmentKind getKind() {
        return kind;
    }

    public UUID getOwnerAccountId() {
        return ownerAccountId;
    }

    public String getName() {
        return name;
    }

    public EnvironmentStatus getStatus() {
        return status;
    }

    public UUID getTemplateId() {
        return templateId;
    }

    public long getEpoch() {
        return epoch;
    }

    public String getProvisioningStep() {
        return provisioningStep;
    }

    public String getProvisioningError() {
        return provisioningError;
    }

    public Instant getLastActivityAt() {
        return lastActivityAt;
    }

    public Instant getCreatedAt() {
        return createdAt;
    }
}
