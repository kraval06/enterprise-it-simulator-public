package io.mrta.simulator.simaudit;

import io.mrta.simulator.common.tenancy.EnvKey;
import java.util.List;
import java.util.UUID;
import org.springframework.data.jpa.repository.JpaRepository;

public interface AuditEventRepository extends JpaRepository<AuditEvent, EnvKey> {

    List<AuditEvent> findByEnvironmentIdAndTargetIdOrderByTimestamp(UUID environmentId, String targetId);
}
