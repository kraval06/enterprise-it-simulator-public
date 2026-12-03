package io.mrta.simulator.domain.model;

import jakarta.persistence.Column;
import jakarta.persistence.GeneratedValue;
import jakarta.persistence.GenerationType;
import jakarta.persistence.Id;
import jakarta.persistence.IdClass;
import jakarta.persistence.MappedSuperclass;
import java.util.UUID;

/**
 * HAND-WRITTEN. Base for environment-scoped rows whose id is a database identity
 * (append-only event streams). New rows get their id from the identity column.
 */
@MappedSuperclass
@IdClass(EnvLongKey.class)
public abstract class EnvScopedLongEntity {

    @Id
    @Column(name = "environment_id", nullable = false, updatable = false)
    private UUID environmentId;

    @Id
    @GeneratedValue(strategy = GenerationType.IDENTITY)
    @Column(name = "id", nullable = false, updatable = false)
    private Long id;

    protected EnvScopedLongEntity() {
    }

    protected EnvScopedLongEntity(UUID environmentId, Long id) {
        this.environmentId = environmentId;
        this.id = id;
    }

    @com.fasterxml.jackson.annotation.JsonIgnore // never part of an API response: the environment is implicit
    public UUID getEnvironmentId() {
        return environmentId;
    }

    public Long getId() {
        return id;
    }
}
