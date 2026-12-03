package io.mrta.simulator.common.tenancy;

import java.io.Serializable;
import java.util.Objects;
import java.util.UUID;

/** Composite primary key of every environment-scoped row: (environment_id, id). */
public class EnvKey implements Serializable {

    private UUID environmentId;
    private String id;

    protected EnvKey() {
    }

    public EnvKey(UUID environmentId, String id) {
        this.environmentId = environmentId;
        this.id = id;
    }

    public UUID getEnvironmentId() {
        return environmentId;
    }

    public String getId() {
        return id;
    }

    @Override
    public boolean equals(Object o) {
        return o instanceof EnvKey k && Objects.equals(environmentId, k.environmentId) && Objects.equals(id, k.id);
    }

    @Override
    public int hashCode() {
        return Objects.hash(environmentId, id);
    }

    @Override
    public String toString() {
        return environmentId + "/" + id;
    }
}
