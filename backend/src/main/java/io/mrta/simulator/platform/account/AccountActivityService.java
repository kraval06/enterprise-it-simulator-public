package io.mrta.simulator.platform.account;

import java.sql.Timestamp;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.UUID;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;

/**
 * Records QUALIFYING account activity: the timestamp the inactivity policy measures (platform_account.last_activity_at,
 * UTC). What qualifies, exactly:
 * <ul>
 * <li>an interactive sign-in with the account's password (and registration);</li>
 * <li>a successful (status below 400) state-changing request (POST, PUT, PATCH, DELETE) made in the account's signed-in
 * session: something the person did in the simulator or on the platform (QualifyingActivityFilter).</li>
 * </ul>
 * What never qualifies: reads (GET/HEAD/OPTIONS, which is everything the browser does on a timer: ticket and event
 * polling, monitoring refreshes, event streams), signing out, failed or refused requests, and anything that runs on the
 * server by itself (the heartbeat, Automated Support, scheduled jobs, mail). A browser tab left open therefore can't keep
 * an account alive. The column is written at most once a minute per account, and a qualifying activity also clears a
 * pending inactivity warning (a new inactive stretch gets its own reminder).
 */
@Service
public class AccountActivityService {

    static final Duration GRANULARITY = Duration.ofMinutes(1);

    private final JdbcClient jdbc;
    private final Clock clock;

    public AccountActivityService(JdbcClient jdbc, Clock clock) {
        this.jdbc = jdbc;
        this.clock = clock;
    }

    /**
     * Records qualifying activity now, in the caller's transaction (or its own). Returns false if the account can't be
     * active: deleted, disabled, being deleted, or an expired guest. Never moves the timestamp backwards.
     */
    @Transactional(propagation = Propagation.REQUIRED)
    public boolean record(UUID accountId) {
        Instant now = clock.instant();
        Timestamp ts = Timestamp.from(now);
        int live = jdbc.sql("""
                UPDATE platform_account SET last_activity_at = ?, inactivity_warning_sent_at = NULL
                WHERE id = ? AND deleted_at IS NULL AND disabled_at IS NULL AND deletion_started_at IS NULL
                  AND (expires_at IS NULL OR expires_at > ?)
                  AND (last_activity_at IS NULL OR last_activity_at < ? OR inactivity_warning_sent_at IS NOT NULL)""")
                .params(ts, accountId, ts, Timestamp.from(now.minus(GRANULARITY))).update();
        if (live > 0) return true;
        // Nothing written: either recorded less than a minute ago (fine) or the account can't be active.
        return jdbc.sql("""
                SELECT count(*) FROM platform_account WHERE id = ? AND deleted_at IS NULL AND disabled_at IS NULL
                  AND deletion_started_at IS NULL AND (expires_at IS NULL OR expires_at > ?)""")
                .params(accountId, ts).query(Long.class).single() > 0;
    }
}
