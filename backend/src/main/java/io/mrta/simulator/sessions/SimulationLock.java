package io.mrta.simulator.sessions;

import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import org.springframework.stereotype.Component;

/** Port of src/lib/simulationLock.ts, per training environment: one start/end at a time; arrivals wait while it's held. */
@Component
public class SimulationLock {

    private final Set<UUID> held = ConcurrentHashMap.newKeySet();

    public boolean tryAcquire(UUID environmentId) {
        return held.add(environmentId);
    }

    public void release(UUID environmentId) {
        held.remove(environmentId);
    }

    public boolean inProgress(UUID environmentId) {
        return held.contains(environmentId);
    }
}
