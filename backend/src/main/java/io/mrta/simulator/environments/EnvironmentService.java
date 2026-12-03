package io.mrta.simulator.environments;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.platform.auth.PlatformPrincipal;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.UUID;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/** Who may use which environment. The single place that answers "does this person own it". */
@Service
public class EnvironmentService {

    private static final Duration ACTIVITY_GRANULARITY = Duration.ofMinutes(1);

    private final TrainingEnvironmentRepository environments;

    public EnvironmentService(TrainingEnvironmentRepository environments) {
        this.environments = environments;
    }

    @Transactional(readOnly = true)
    public List<TrainingEnvironment> listOwned(PlatformPrincipal principal) {
        return environments.findByOwnerAccountIdOrderByCreatedAt(principal.accountId());
    }

    /**
     * The environment if {@code principal} owns it, otherwise 404. Not 403: the answer is
     * the same whether the id exists or not, so guessed ids reveal nothing. Platform
     * administrators get no implicit access to trainees' environments.
     */
    @Transactional(readOnly = true)
    public TrainingEnvironment requireOwned(UUID environmentId, PlatformPrincipal principal) {
        return environments.findById(environmentId)
                .filter(e -> e.isOwnedBy(principal.accountId()))
                .orElseThrow(() -> ApiException.notFound("Environment"));
    }

    /** Like {@link #requireOwned}, and the environment must be usable right now. */
    @Transactional(readOnly = true)
    public TrainingEnvironment requireUsable(UUID environmentId, PlatformPrincipal principal) {
        TrainingEnvironment env = requireOwned(environmentId, principal);
        if (env.getStatus() != EnvironmentStatus.READY) {
            throw ApiException.conflict("environment_not_ready", "Environment is " + env.getStatus().name().toLowerCase());
        }
        return env;
    }

    @Transactional
    public void recordActivity(UUID environmentId) {
        Instant now = Instant.now();
        environments.touchIfOlder(environmentId, now, now.minus(ACTIVITY_GRANULARITY));
    }
}
