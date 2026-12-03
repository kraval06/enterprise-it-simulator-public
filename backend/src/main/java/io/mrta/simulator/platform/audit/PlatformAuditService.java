package io.mrta.simulator.platform.audit;

import java.util.UUID;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;

/** Append-only platform audit (sign-ins, sign-ups, environment lifecycle). Never logs secrets. */
@Service
public class PlatformAuditService {

    private final JdbcClient jdbc;

    public PlatformAuditService(JdbcClient jdbc) {
        this.jdbc = jdbc;
    }

    /** Own transaction: a failed sign-in is recorded even though the request fails. */
    @Transactional(propagation = Propagation.REQUIRES_NEW)
    public void record(UUID actorAccountId, String action, String targetType, String targetId, boolean success,
            String remoteAddr, String details) {
        jdbc.sql("""
                INSERT INTO platform_audit_event (actor_account_id, action, target_type, target_id, success, remote_addr, details)
                VALUES (?, ?, ?, ?, ?, ?, ?)""")
                .params(actorAccountId, action, targetType, targetId, success, remoteAddr, details)
                .update();
    }
}
