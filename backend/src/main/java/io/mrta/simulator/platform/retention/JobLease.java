package io.mrta.simulator.platform.retention;

import java.sql.Timestamp;
import java.time.Clock;
import java.time.Duration;
import java.util.UUID;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Component;

/**
 * A named lease in platform_job_lease: at most one holder at a time across every backend process. A run that crashes
 * simply lets its lease expire, after which the next run takes over (and resumes whatever was half done).
 */
@Component
public class JobLease {

    private final JdbcClient jdbc;
    private final Clock clock;
    /** Leases this process holds right now (holder → name), released on a graceful shutdown. */
    private final java.util.Map<String, String> held = new java.util.concurrent.ConcurrentHashMap<>();

    public JobLease(JdbcClient jdbc, Clock clock) {
        this.jdbc = jdbc;
        this.clock = clock;
    }

    public final class Held implements AutoCloseable {
        private final String name;
        private final String holder;
        private final Duration ttl;

        private Held(String name, String holder, Duration ttl) {
            this.name = name;
            this.holder = holder;
            this.ttl = ttl;
        }

        /** Extends the lease; false if it was lost (expired and taken by another run): stop working. */
        public boolean renew() {
            return jdbc.sql("UPDATE platform_job_lease SET expires_at = ? WHERE name = ? AND holder = ?")
                    .params(Timestamp.from(clock.instant().plus(ttl)), name, holder).update() == 1;
        }

        @Override
        public void close() {
            held.remove(holder);
            jdbc.sql("DELETE FROM platform_job_lease WHERE name = ? AND holder = ?").params(name, holder).update();
        }
    }

    /** Takes the lease if it is free or expired; null if another run holds it. */
    public Held tryAcquire(String name, Duration ttl) {
        String holder = UUID.randomUUID().toString();
        var now = clock.instant();
        int n = jdbc.sql("""
                INSERT INTO platform_job_lease (name, holder, expires_at) VALUES (?, ?, ?)
                ON CONFLICT (name) DO UPDATE SET holder = excluded.holder, expires_at = excluded.expires_at
                WHERE platform_job_lease.expires_at < ?""")
                .params(name, holder, Timestamp.from(now.plus(ttl)), Timestamp.from(now)).update();
        if (n != 1) return null;
        held.put(holder, name);
        return new Held(name, holder, ttl);
    }

    /**
     * On a graceful shutdown (restart, redeploy) a run that was interrupted gives its lease back, so the next process
     * can resume at once instead of waiting for the lease to expire. Safe: every cleanup step is its own transaction and
     * idempotent, and the next run resumes from deletion_started_at. A crash still relies on expiry.
     */
    @jakarta.annotation.PreDestroy
    public void releaseHeldOnShutdown() {
        held.forEach((holder, name) -> {
            try {
                jdbc.sql("DELETE FROM platform_job_lease WHERE name = ? AND holder = ?").params(name, holder).update();
            } catch (RuntimeException ignored) {
                // The database may already be unavailable; the lease then expires on its own.
            }
        });
        held.clear();
    }
}
