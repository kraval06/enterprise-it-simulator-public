package io.mrta.simulator.environments;

import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.Size;
import java.time.Instant;

public final class EnvironmentDtos {

    private EnvironmentDtos() {
    }

    public record EnvironmentView(String id, String name, String kind, String status, String provisioningStep, String provisioningError,
            Instant createdAt, Instant lastActivityAt) {

        public static EnvironmentView of(TrainingEnvironment e) {
            return new EnvironmentView(e.getId().toString(), e.getName(), e.getKind().name(), e.getStatus().name(), e.getProvisioningStep(),
                    e.getProvisioningError(), e.getCreatedAt(), e.getLastActivityAt());
        }
    }

    public record CreateEnvironment(@NotBlank @Size(max = 80) String name) {
    }

    /** The environment's name, typed again: deleting is permanent. */
    public record DeleteEnvironment(String confirmName) {
    }
}
