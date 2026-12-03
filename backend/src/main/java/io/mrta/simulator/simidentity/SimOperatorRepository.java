package io.mrta.simulator.simidentity;

import io.mrta.simulator.common.tenancy.EnvKey;
import java.util.List;
import java.util.Optional;
import java.util.UUID;
import org.springframework.data.jpa.repository.JpaRepository;

/** Every method takes the environment explicitly. Row-level security enforces it a second time. */
public interface SimOperatorRepository extends JpaRepository<SimOperator, EnvKey> {

    Optional<SimOperator> findByEnvironmentIdAndId(UUID environmentId, String id);

    Optional<SimOperator> findByEnvironmentIdAndUsername(UUID environmentId, String username);

    List<SimOperator> findByEnvironmentIdAndSystemFalseAndDeletedAtIsNullAndDisabledAtIsNullOrderByUsername(UUID environmentId);
}
