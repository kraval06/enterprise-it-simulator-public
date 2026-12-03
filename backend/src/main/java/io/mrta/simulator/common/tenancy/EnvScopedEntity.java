package io.mrta.simulator.common.tenancy;

import jakarta.persistence.Column;
import jakarta.persistence.Id;
import jakarta.persistence.IdClass;
import jakarta.persistence.MappedSuperclass;
import java.util.UUID;

/**
 * Base class for every row that belongs to one training environment. The environment is
 * part of the primary key, so the same legacy id can exist in many environments and no
 * lookup can ignore the environment.
 *
 * <p>Relationships are mapped as plain id columns, not {@code @ManyToOne}: every join
 * is an explicit, environment-scoped repository query. The database's composite
 * foreign keys keep references inside one environment.
 */
@MappedSuperclass
@IdClass(EnvKey.class)
public abstract class EnvScopedEntity {

    @Id
    @Column(name = "environment_id", nullable = false, updatable = false)
    private UUID environmentId;

    @Id
    @Column(name = "id", nullable = false, updatable = false)
    private String id;

    protected EnvScopedEntity() {
    }

    protected EnvScopedEntity(UUID environmentId, String id) {
        this.environmentId = environmentId;
        this.id = id;
    }

    @com.fasterxml.jackson.annotation.JsonIgnore // never part of an API response: the environment is implicit
    public UUID getEnvironmentId() {
        return environmentId;
    }

    public String getId() {
        return id;
    }

    public EnvKey key() {
        return new EnvKey(environmentId, id);
    }
}
