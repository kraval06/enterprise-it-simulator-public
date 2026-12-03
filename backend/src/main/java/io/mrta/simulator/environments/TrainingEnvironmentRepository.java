package io.mrta.simulator.environments;

import jakarta.persistence.LockModeType;
import java.time.Instant;
import java.util.List;
import java.util.Optional;
import java.util.UUID;
import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.data.jpa.repository.Lock;
import org.springframework.data.jpa.repository.Modifying;
import org.springframework.data.jpa.repository.Query;

public interface TrainingEnvironmentRepository extends JpaRepository<TrainingEnvironment, UUID> {

    List<TrainingEnvironment> findByOwnerAccountIdOrderByCreatedAt(UUID ownerAccountId);

    List<TrainingEnvironment> findByStatus(EnvironmentStatus status);

    long countByOwnerAccountIdAndStatusNot(UUID ownerAccountId, EnvironmentStatus status);

    @Lock(LockModeType.PESSIMISTIC_WRITE)
    @Query("select e from TrainingEnvironment e where e.id = ?1")
    Optional<TrainingEnvironment> lockById(UUID id);

    /** Throttled activity stamp: one write per environment per minute at most. */
    @Modifying
    @Query("update TrainingEnvironment e set e.lastActivityAt = ?2 where e.id = ?1 and e.lastActivityAt < ?3")
    int touchIfOlder(UUID id, Instant now, Instant olderThan);
}
