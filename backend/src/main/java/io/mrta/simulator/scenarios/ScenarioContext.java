package io.mrta.simulator.scenarios;

import io.mrta.simulator.simidentity.SimActor;
import java.time.Instant;
import java.util.Set;

/**
 * One generation attempt (legacy ScenarioContext). {@code busy} holds the ids of employees, devices, printers, shares and
 * assets already involved in an unresolved ticket: never reused, so two open tickets never fight over one resource.
 */
public record ScenarioContext(Rng rng, Set<String> busy, Instant now, SimActor actor) {

    public long nowMs() {
        return now.toEpochMilli();
    }

    public Instant ago(long ms) {
        return now.minusMillis(ms);
    }

    public Instant minutesAgo(long minutes) {
        return ago(minutes * 60_000);
    }
}
