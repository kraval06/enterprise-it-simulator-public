package io.mrta.simulator.domain.repo;

import java.util.List;
import java.util.Optional;
import java.util.UUID;
import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.data.repository.NoRepositoryBean;

/**
 * HAND-WRITTEN. Base repository for every environment-scoped entity: each lookup names the
 * environment explicitly (RLS enforces it a second time).
 */
@NoRepositoryBean
public interface EnvRepository<T, K, I> extends JpaRepository<T, K> {

    Optional<T> findByEnvironmentIdAndId(UUID environmentId, I id);

    List<T> findByEnvironmentId(UUID environmentId);

    List<T> findByEnvironmentId(UUID environmentId, org.springframework.data.domain.Sort sort);

    List<T> findByEnvironmentId(UUID environmentId, org.springframework.data.domain.Sort sort, org.springframework.data.domain.Limit limit);

    long countByEnvironmentId(UUID environmentId);
}
