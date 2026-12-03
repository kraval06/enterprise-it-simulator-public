package io.mrta.simulator.platform.retention;

import io.mrta.simulator.common.Product;
import io.mrta.simulator.platform.audit.PlatformAuditService;
import io.mrta.simulator.platform.auth.AuthService;
import io.mrta.simulator.platform.auth.PlatformSessions;
import io.mrta.simulator.platform.mail.MailDispatcher;
import io.mrta.simulator.platform.mail.MailOutbox;
import io.mrta.simulator.snapshots.SnapshotService;
import java.sql.Timestamp;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneOffset;
import java.time.format.DateTimeFormatter;
import java.util.List;
import java.util.UUID;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

/**
 * Deletes registered accounts after the inactivity period (RetentionPolicy) and guest demos after their 24 hours, with
 * everything they own. One run at a time (a lease), never more than {@code batch-size} accounts per run, and every
 * step idempotent, so a run that is interrupted anywhere is finished by the next one.
 *
 * <p>Per account:
 * <ol>
 * <li><b>Decide</b>, in one transaction holding the account row's lock (the same lock a sign-in takes): re-check
 * eligibility against the current clock; if it still holds, set deletion_started_at (from now on the account can't sign
 * in and its activity isn't recorded), end its sessions (epoch + stored sessions). A sign-in that won the lock first
 * moved last_activity_at, so the re-check fails and the account is kept.</li>
 * <li><b>Environments</b>, one at a time, through the same path as an owner deleting one (SnapshotService): marked
 * DELETING (the heartbeat, automation and every request stop using it), then one environment-scoped transaction
 * removes its rows and snapshot rows and queues the snapshot files, which are removed after commit and retried until
 * gone. Only TRAINEE environments: a template or developer environment stops the deletion with an error.</li>
 * <li><b>Finish</b>, in one transaction: no environment may remain; tokens and queued mail to the address are removed;
 * a registered account is anonymized exactly like a self-deletion (the row stays as a tombstone so history keeps an
 * opaque id), a guest row is removed. An audit event records the id, the reason and counts, never the address.</li>
 * </ol>
 * Accounts already marked (deletion_started_at) are resumed first. Dry-run mode only counts.
 */
@Service
public class AccountCleanupService {

    private static final Logger log = LoggerFactory.getLogger(AccountCleanupService.class);
    static final String LEASE = "account-cleanup";
    private static final DateTimeFormatter WHEN = DateTimeFormatter.ofPattern("EEEE d MMMM yyyy, HH:mm 'UTC'").withZone(ZoneOffset.UTC);

    public enum Reason {
        INACTIVE("ACCOUNT_DELETED_INACTIVE"), GUEST_EXPIRED("GUEST_EXPIRED");

        final String auditAction;

        Reason(String auditAction) {
            this.auditAction = auditAction;
        }
    }

    /** Counts only: no address, no name, no id. */
    public record Result(boolean ran, boolean dryRun, int warningsQueued, int inactiveDeleted, int guestsDeleted, int incomplete,
            int wouldWarn, int wouldDeleteInactive, int wouldDeleteGuests) {
        static Result skipped() {
            return new Result(false, false, 0, 0, 0, 0, 0, 0, 0);
        }
    }

    private final JdbcClient jdbc;
    private final TransactionTemplate tx;
    private final SnapshotService snapshots;
    private final RetentionPolicy policy;
    private final JobLease lease;
    private final MailOutbox mail;
    private final MailDispatcher dispatcher;
    private final PlatformAuditService audit;
    private final PlatformSessions sessions;
    private final AuthService auth;
    private final Clock clock;
    private final boolean enabled;
    private final boolean dryRun;
    private final int batchSize;
    private final boolean devOutbox;
    private final String origin;

    public AccountCleanupService(JdbcClient jdbc, PlatformTransactionManager txManager, SnapshotService snapshots, RetentionPolicy policy,
            JobLease lease, MailOutbox mail, MailDispatcher dispatcher, PlatformAuditService audit, PlatformSessions sessions, AuthService auth,
            Clock clock, @Value("${mrta.retention.enabled:true}") boolean enabled, @Value("${mrta.retention.dry-run:false}") boolean dryRun,
            @Value("${mrta.retention.batch-size:25}") int batchSize, @Value("${mrta.mail.dev-outbox:false}") boolean devOutbox,
            @Value("${mrta.frontend-origin}") String origin) {
        this.jdbc = jdbc;
        this.tx = new TransactionTemplate(txManager);
        this.snapshots = snapshots;
        this.policy = policy;
        this.lease = lease;
        this.mail = mail;
        this.dispatcher = dispatcher;
        this.audit = audit;
        this.sessions = sessions;
        this.auth = auth;
        this.clock = clock;
        this.enabled = enabled;
        this.dryRun = dryRun;
        this.batchSize = Math.max(1, batchSize);
        this.devOutbox = devOutbox;
        this.origin = origin.replaceAll("/+$", "");
    }

    public boolean dryRun() {
        return dryRun;
    }

    /** One scheduled run with the configured mode. */
    public Result run() {
        if (!enabled) return Result.skipped();
        return run(dryRun);
    }

    public Result run(boolean dry) {
        try (JobLease.Held held = lease.tryAcquire(LEASE, Duration.ofMinutes(15))) {
            if (held == null) {
                log.info("Account cleanup: another run is in progress; skipped");
                return Result.skipped();
            }
            Result r = dry ? count() : execute(held);
            log.info("Account cleanup{}: warnings {} | inactive deleted {} | guests deleted {} | incomplete {} | would warn {} | would delete {} inactive, {} guests",
                    dry ? " (DRY RUN, nothing changed)" : "", r.warningsQueued(), r.inactiveDeleted(), r.guestsDeleted(), r.incomplete(), r.wouldWarn(),
                    r.wouldDeleteInactive(), r.wouldDeleteGuests());
            return r;
        }
    }

    // ── what is due ─────────────────────────────────────────────────────────────────

    private Timestamp cutoff(Instant now) {
        return Timestamp.from(now.minus(policy.threshold()));
    }

    /** Accounts whose deletion began but didn't finish (an interrupted run), oldest first. */
    private List<UUID> resumable(int limit) {
        return jdbc.sql("SELECT id FROM platform_account WHERE deletion_started_at IS NOT NULL AND deleted_at IS NULL ORDER BY deletion_started_at LIMIT ?")
                .param(limit).query(UUID.class).list();
    }

    private List<UUID> dueInactive(Instant now, int limit) {
        return jdbc.sql("SELECT a.id FROM platform_account a WHERE a.deletion_started_at IS NULL AND " + RetentionPolicy.ELIGIBLE
                + " ORDER BY a.last_activity_at NULLS FIRST LIMIT ?").params(cutoff(now), limit).query(UUID.class).list();
    }

    private List<UUID> dueGuests(Instant now, int limit) {
        return jdbc.sql("""
                SELECT id FROM platform_account WHERE role = 'GUEST' AND deleted_at IS NULL AND deletion_started_at IS NULL AND expires_at <= ?
                ORDER BY expires_at LIMIT ?""").params(Timestamp.from(now), limit).query(UUID.class).list();
    }

    private String warnWhere() {
        return " AND a.deletion_started_at IS NULL AND a.inactivity_warning_sent_at IS NULL AND a.email_verified_at IS NOT NULL"
                + " AND greatest(coalesce(a.last_activity_at, a.retention_applies_from), a.retention_applies_from) > ?";
    }

    private List<UUID> dueWarnings(Instant now, int limit) {
        Timestamp warnCutoff = Timestamp.from(now.minus(policy.threshold()).plus(policy.warningBefore()));
        return jdbc.sql("SELECT a.id FROM platform_account a WHERE " + RetentionPolicy.ELIGIBLE + warnWhere() + " LIMIT ?")
                .params(warnCutoff, cutoff(now), limit).query(UUID.class).list();
    }

    private Result count() {
        Instant now = clock.instant();
        int warn = mailConfigured() ? dueWarnings(now, Integer.MAX_VALUE).size() : 0;
        return new Result(true, true, 0, 0, 0, 0, warn, dueInactive(now, Integer.MAX_VALUE).size(), dueGuests(now, Integer.MAX_VALUE).size());
    }

    private boolean mailConfigured() {
        return dispatcher.smtpConfigured() || devOutbox;
    }

    // ── a real run ──────────────────────────────────────────────────────────────────

    private Result execute(JobLease.Held held) {
        int warnings = 0, inactive = 0, guests = 0, incomplete = 0, budget = batchSize;
        // 1. Finish what an earlier run started.
        for (UUID id : resumable(budget)) {
            if (!held.renew()) return new Result(true, false, warnings, inactive, guests, incomplete + 1, 0, 0, 0);
            budget--;
            Outcome o = finishDeletion(id);
            if (o == Outcome.INACTIVE) inactive++;
            else if (o == Outcome.GUEST) guests++;
            else incomplete++;
        }
        Instant now = clock.instant();
        // 2. Expired guests (cheap, and the resource limits depend on them being gone).
        for (UUID id : dueGuests(now, Math.max(0, budget))) {
            if (!held.renew()) break;
            budget--;
            if (!begin(id, Reason.GUEST_EXPIRED)) continue;
            if (finishDeletion(id) == Outcome.GUEST) guests++;
            else incomplete++;
        }
        // 3. Inactive registered accounts.
        for (UUID id : dueInactive(clock.instant(), Math.max(0, budget))) {
            if (!held.renew()) break;
            budget--;
            if (!begin(id, Reason.INACTIVE)) continue;
            if (finishDeletion(id) == Outcome.INACTIVE) inactive++;
            else incomplete++;
        }
        // 4. Reminders (never block deletions: they are queued mail, and delivery is the dispatcher's business).
        if (mailConfigured()) {
            for (UUID id : dueWarnings(clock.instant(), 200)) {
                try {
                    if (warn(id)) warnings++;
                } catch (RuntimeException e) {
                    log.warn("Couldn't queue an inactivity reminder: {}", e.getClass().getSimpleName());
                }
            }
        }
        return new Result(true, false, warnings, inactive, guests, incomplete, 0, 0, 0);
    }

    /**
     * Step 1 (decide): under the account row's lock, re-checks that the account is still due and marks it. Returns false
     * (and changes nothing) if it no longer is: a sign-in or other activity happened meanwhile, or it became protected.
     */
    boolean begin(UUID accountId, Reason reason) {
        Boolean marked = tx.execute(s -> {
            Instant now = clock.instant();
            String predicate = reason == Reason.GUEST_EXPIRED
                    ? "a.role = 'GUEST' AND a.deleted_at IS NULL AND a.expires_at <= ?"
                    : RetentionPolicy.ELIGIBLE;
            Timestamp param = reason == Reason.GUEST_EXPIRED ? Timestamp.from(now) : cutoff(now);
            List<UUID> locked = jdbc.sql("SELECT a.id FROM platform_account a WHERE a.id = ? AND a.deletion_started_at IS NULL AND " + predicate
                    + " FOR UPDATE OF a").params(accountId, param).query(UUID.class).list();
            if (locked.isEmpty()) return false;
            jdbc.sql("UPDATE platform_account SET deletion_started_at = ?, session_epoch = session_epoch + 1 WHERE id = ?")
                    .params(Timestamp.from(now), accountId).update();
            sessions.revokeAll(accountId);
            return true;
        });
        return Boolean.TRUE.equals(marked);
    }

    /** Deletes one guest now (the guest ending its demo, or a failed creation). Safe to call twice. */
    public boolean deleteGuestNow(UUID guestId) {
        if (!begin(guestId, Reason.GUEST_EXPIRED)) {
            boolean started = jdbc.sql("SELECT count(*) FROM platform_account WHERE id = ? AND role = 'GUEST' AND deletion_started_at IS NOT NULL AND deleted_at IS NULL")
                    .param(guestId).query(Long.class).single() > 0;
            if (!started) return false;
        }
        return finishDeletion(guestId) == Outcome.GUEST;
    }

    enum Outcome {
        INACTIVE, GUEST, INCOMPLETE
    }

    /** Steps 2 and 3 for an account already marked. Idempotent; INCOMPLETE leaves it marked for the next run. */
    Outcome finishDeletion(UUID accountId) {
        String role = jdbc.sql("SELECT role FROM platform_account WHERE id = ? AND deletion_started_at IS NOT NULL AND deleted_at IS NULL")
                .param(accountId).query(String.class).optional().orElse(null);
        if (role == null) return Outcome.INCOMPLETE;
        Reason reason = "GUEST".equals(role) ? Reason.GUEST_EXPIRED : Reason.INACTIVE;
        List<UUID> envs = jdbc.sql("SELECT id FROM training_environment WHERE owner_account_id = ? ORDER BY created_at")
                .param(accountId).query(UUID.class).list();
        int removed = 0;
        for (UUID env : envs) {
            try {
                if (!snapshots.deleteForCleanup(env, accountId, reason.name())) {
                    log.info("Account cleanup: an environment is busy (restoring); will retry");
                    return Outcome.INCOMPLETE;
                }
                removed++;
            } catch (IllegalStateException e) {
                log.error("Account cleanup refused: {}", e.getMessage());
                return Outcome.INCOMPLETE;
            } catch (RuntimeException e) {
                log.warn("Account cleanup: deleting an environment failed ({}); will retry", e.getClass().getSimpleName());
                return Outcome.INCOMPLETE;
            }
        }
        String hash = auth.unusableHash();
        final int envCount = removed;
        Boolean done = tx.execute(s -> {
            String email = jdbc.sql("SELECT email FROM platform_account WHERE id = ? AND deletion_started_at IS NOT NULL AND deleted_at IS NULL FOR UPDATE")
                    .param(accountId).query(String.class).optional().orElse(null);
            if (email == null) return false;
            long left = jdbc.sql("SELECT count(*) FROM training_environment WHERE owner_account_id = ?").param(accountId).query(Long.class).single();
            if (left > 0) return false;
            jdbc.sql("DELETE FROM platform_account_token WHERE account_id = ?").param(accountId).update();
            jdbc.sql("DELETE FROM platform_mail_outbox WHERE lower(to_address) = lower(?)").param(email).update();
            sessions.revokeAll(accountId);
            if (reason == Reason.GUEST_EXPIRED) {
                jdbc.sql("DELETE FROM platform_account WHERE id = ? AND role = 'GUEST'").param(accountId).update();
            } else {
                // The same anonymization as a self-deletion (PlatformAccount.anonymizeAndDelete).
                jdbc.sql("""
                        UPDATE platform_account SET deleted_at = ?, email = 'deleted-' || id || '@deleted.invalid', display_name = 'Deleted account',
                          password_hash = ?, session_epoch = session_epoch + 1, updated_at = ?
                        WHERE id = ? AND role = 'TRAINEE'""")
                        .params(Timestamp.from(clock.instant()), hash, Timestamp.from(clock.instant()), accountId).update();
            }
            return true;
        });
        if (!Boolean.TRUE.equals(done)) return Outcome.INCOMPLETE;
        audit.record(null, reason.auditAction, "PlatformAccount", accountId.toString(), true, null, envCount + " environment(s) deleted");
        return reason == Reason.GUEST_EXPIRED ? Outcome.GUEST : Outcome.INACTIVE;
    }

    /** Queues one reminder (at most one per inactive stretch: activity clears the mark). */
    private boolean warn(UUID accountId) {
        Boolean queued = tx.execute(s -> {
            Instant now = clock.instant();
            Timestamp warnCutoff = Timestamp.from(now.minus(policy.threshold()).plus(policy.warningBefore()));
            var row = jdbc.sql("SELECT a.email, a.display_name, a.last_activity_at, a.retention_applies_from FROM platform_account a WHERE a.id = ? AND "
                    + RetentionPolicy.ELIGIBLE + warnWhere() + " FOR UPDATE OF a SKIP LOCKED")
                    .params(accountId, warnCutoff, cutoff(now))
                    .query((rs, i) -> new Object[] {rs.getString(1), rs.getString(2), rs.getTimestamp(3), rs.getTimestamp(4)}).optional().orElse(null);
            if (row == null) return false;
            Instant last = row[2] == null ? null : ((Timestamp) row[2]).toInstant();
            Instant deletion = policy.deletionAfter(last, ((Timestamp) row[3]).toInstant());
            mail.enqueue((String) row[0], "Your " + Product.NAME + " account will be deleted soon", """
                    Hello %s,

                    Your %s account has had no activity for a while. Under the inactivity policy, the account and all of its
                    saved training data will be permanently deleted after %s.

                    To keep it, sign in before then: %s/platform/login

                    Your account and all saved training data will be permanently deleted after %d consecutive days of
                    inactivity. Log in at least once every %d days to keep your progress.
                    """.formatted((String) row[1], Product.NAME, WHEN.format(deletion), origin, policy.threshold().toDays(),
                    policy.threshold().toDays()));
            jdbc.sql("UPDATE platform_account SET inactivity_warning_sent_at = ? WHERE id = ?").params(Timestamp.from(now), accountId).update();
            return true;
        });
        return Boolean.TRUE.equals(queued);
    }
}
