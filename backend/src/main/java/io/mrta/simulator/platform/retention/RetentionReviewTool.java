package io.mrta.simulator.platform.retention;

import java.sql.Timestamp;
import java.time.Clock;
import java.util.List;
import java.util.UUID;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Component;
import org.springframework.transaction.annotation.Transactional;

/**
 * The operator's review of accounts that existed before the inactivity policy (scripts/migration/run-tool.sh
 * retention-review). Those accounts are NOT subject to automatic deletion until reviewed here. Review (default) lists
 * them (id, role, created, last sign-in, environments, protected or not; never the address) and changes nothing. With
 * --mrta.retention.apply=true it initializes the policy for the unprotected ones: retention_applies_from = now and
 * last_activity_at = now, so each gets the full inactivity period from today, never less. Protected accounts
 * (administrators, owners of developer or template environments, exempt) are listed and left alone. Idempotent:
 * initialized accounts aren't touched again.
 */
@Component
public class RetentionReviewTool {

    private static final Logger log = LoggerFactory.getLogger(RetentionReviewTool.class);

    public record Row(UUID id, String role, String created, String lastSignIn, long environments, boolean isProtected) {
    }

    private final JdbcClient jdbc;
    private final Clock clock;
    private final RetentionPolicy policy;

    public RetentionReviewTool(JdbcClient jdbc, Clock clock, RetentionPolicy policy) {
        this.jdbc = jdbc;
        this.clock = clock;
        this.policy = policy;
    }

    public List<Row> pending() {
        return jdbc.sql("""
                SELECT a.id, a.role, a.created_at::text,
                  (SELECT max(ev.occurred_at)::text FROM platform_audit_event ev WHERE ev.actor_account_id = a.id AND ev.action = 'LOGIN' AND ev.success),
                  (SELECT count(*) FROM training_environment e WHERE e.owner_account_id = a.id),
                  """ + RetentionPolicy.PROTECTED + """
                FROM platform_account a
                WHERE a.deleted_at IS NULL AND a.role <> 'GUEST' AND a.retention_applies_from IS NULL ORDER BY a.created_at""")
                .query((rs, i) -> new Row(rs.getObject(1, UUID.class), rs.getString(2), rs.getString(3), rs.getString(4), rs.getLong(5), rs.getBoolean(6)))
                .list();
    }

    /** Initializes the unprotected pending accounts with a full grace period. Returns how many. */
    @Transactional
    public int apply() {
        Timestamp now = Timestamp.from(clock.instant());
        return jdbc.sql("""
                UPDATE platform_account a SET retention_applies_from = ?, last_activity_at = greatest(coalesce(a.last_activity_at, ?), ?),
                  inactivity_warning_sent_at = NULL
                WHERE a.deleted_at IS NULL AND a.role = 'TRAINEE' AND a.retention_applies_from IS NULL AND NOT """ + RetentionPolicy.PROTECTED)
                .params(now, now, now).update();
    }

    public void run(boolean apply) {
        List<Row> rows = pending();
        log.info("retention-review: {} account(s) from before the inactivity policy ({} days); not subject to it until initialized", rows.size(),
                policy.threshold().toDays());
        for (Row r : rows) {
            log.info("  {}  {}  created {}  last sign-in {}  environments {}  {}", r.id(), r.role(), r.created(),
                    r.lastSignIn() == null ? "never" : r.lastSignIn(), r.environments(), r.isProtected() ? "PROTECTED (never deleted)" : "would be initialized");
        }
        if (!apply) {
            log.info("retention-review: review only, nothing changed. Re-run with --mrta.retention.apply=true to initialize the unprotected ones.");
            return;
        }
        int n = apply();
        log.info("retention-review: initialized {} account(s); each has the full {} days from now", n, policy.threshold().toDays());
    }
}
