package io.mrta.simulator.platform.account;

import java.util.Optional;
import java.util.UUID;
import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.data.jpa.repository.Query;

public interface PlatformAccountRepository extends JpaRepository<PlatformAccount, UUID> {

    @Query("select a from PlatformAccount a where lower(a.email) = lower(?1) and a.deletedAt is null")
    Optional<PlatformAccount> findLiveByEmail(String email);

    @Query("select count(a) from PlatformAccount a where a.role = io.mrta.simulator.platform.account.PlatformRole.PLATFORM_ADMIN"
            + " and a.deletedAt is null and a.disabledAt is null")
    long countLiveAdmins();

    /** Locks the account row (SELECT … FOR UPDATE) for the rest of the transaction. */
    @org.springframework.data.jpa.repository.Lock(jakarta.persistence.LockModeType.PESSIMISTIC_WRITE)
    @Query("select a from PlatformAccount a where a.id = ?1")
    Optional<PlatformAccount> lockById(UUID id);

    @Query("select a from PlatformAccount a where a.deletedAt is null order by a.createdAt")
    java.util.List<PlatformAccount> findAllLive();
}
