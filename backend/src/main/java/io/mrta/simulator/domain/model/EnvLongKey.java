package io.mrta.simulator.domain.model;

import java.io.Serializable;
import java.util.Objects;
import java.util.UUID;

/** HAND-WRITTEN. Composite key for the two legacy tables with integer ids (TicketEvent, SensorSample). */
public class EnvLongKey implements Serializable {

    private UUID environmentId;
    private Long id;

    protected EnvLongKey() {
    }

    public EnvLongKey(UUID environmentId, Long id) {
        this.environmentId = environmentId;
        this.id = id;
    }

    @Override
    public boolean equals(Object o) {
        return o instanceof EnvLongKey k && Objects.equals(environmentId, k.environmentId) && Objects.equals(id, k.id);
    }

    @Override
    public int hashCode() {
        return Objects.hash(environmentId, id);
    }
}
