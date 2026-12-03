package io.mrta.simulator.platform.retention;

import io.mrta.simulator.platform.account.PlatformAccount;
import io.mrta.simulator.platform.account.PlatformRole;
import java.time.Duration;
import java.time.Instant;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Component;

/**
 * The registered-account inactivity policy, as configuration and as one SQL predicate shared by every query that
 * decides (the scheduled cleanup, its re-check under the row lock, the review tool), so they can't disagree.
 *
 * <p>An account is deleted for inactivity when ALL of these hold:
 * <ul>
 * <li>it is a live, enabled TRAINEE (Platform Administrators, guests and disabled accounts never are: guests have their
 * own 24-hour expiry, and a disabled account is waiting for an administrator's decision);</li>
 * <li>it is not retention_exempt and owns no developer or template environment (imported developer data is never
 * deleted automatically);</li>
 * <li>the policy applies to it (retention_applies_from set: at registration for new accounts; for accounts from before
 * the policy, only once an operator initialized them with the review tool);</li>
 * <li>its last qualifying activity (or, if none was ever recorded, the moment the policy started applying) is at least
 * {@code threshold} ago (7 full days = 168 hours by default).</li>
 * </ul>
 */
@Component
public class RetentionPolicy {

    /** The account predicate, for table alias {@code a}; the one parameter is the cutoff (now − threshold). */
    static final String ELIGIBLE = """
            a.deleted_at IS NULL AND a.disabled_at IS NULL AND a.role = 'TRAINEE' AND NOT a.retention_exempt
              AND a.retention_applies_from IS NOT NULL
              AND greatest(coalesce(a.last_activity_at, a.retention_applies_from), a.retention_applies_from) <= ?
              AND NOT EXISTS (SELECT 1 FROM training_environment e WHERE e.owner_account_id = a.id AND e.kind <> 'TRAINEE')""";

    /** Accounts that can never be deleted for inactivity, whatever their activity (alias {@code a}). */
    static final String PROTECTED = """
            (a.role <> 'TRAINEE' OR a.retention_exempt
              OR EXISTS (SELECT 1 FROM training_environment e WHERE e.owner_account_id = a.id AND e.kind <> 'TRAINEE'))""";

    private final Duration threshold;
    private final Duration warningBefore;
    private final JdbcClient jdbc;

    public RetentionPolicy(@Value("${mrta.retention.inactivity-threshold:P7D}") Duration threshold,
            @Value("${mrta.retention.warning-before:P1D}") Duration warningBefore, JdbcClient jdbc) {
        if (threshold.compareTo(Duration.ofDays(1)) < 0) {
            throw new IllegalArgumentException("mrta.retention.inactivity-threshold must be at least one day");
        }
        if (warningBefore.isNegative() || warningBefore.compareTo(threshold) >= 0) {
            throw new IllegalArgumentException("mrta.retention.warning-before must be between zero and the threshold");
        }
        this.threshold = threshold;
        this.warningBefore = warningBefore;
        this.jdbc = jdbc;
    }

    public Duration threshold() {
        return threshold;
    }

    public Duration warningBefore() {
        return warningBefore;
    }

    /** How the policy applies to one account, for its settings page. */
    public record Status(boolean applies, String exemptReason, Instant deletionAfter) {
    }

    public Status statusOf(PlatformAccount a) {
        if (a.getRole() == PlatformRole.PLATFORM_ADMIN) return new Status(false, "platform_admin", null);
        if (a.getRole() == PlatformRole.GUEST) return new Status(false, "guest", null);
        boolean ownsProtected = jdbc.sql("SELECT count(*) FROM training_environment WHERE owner_account_id = ? AND kind <> 'TRAINEE'")
                .param(a.getId()).query(Long.class).single() > 0;
        if (a.isRetentionExempt() || ownsProtected) return new Status(false, "protected", null);
        if (a.getRetentionAppliesFrom() == null) return new Status(false, "not_yet_applied", null);
        return new Status(true, null, deletionAfter(a.getLastActivityAt(), a.getRetentionAppliesFrom()));
    }

    /** When an account becomes eligible: {@code threshold} after the later of its last activity and the policy start. */
    public Instant deletionAfter(Instant lastActivity, Instant appliesFrom) {
        Instant basis = lastActivity == null || lastActivity.isBefore(appliesFrom) ? appliesFrom : lastActivity;
        return basis.plus(threshold);
    }
}
