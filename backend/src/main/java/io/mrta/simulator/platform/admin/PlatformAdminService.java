package io.mrta.simulator.platform.admin;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.platform.account.PlatformAccount;
import io.mrta.simulator.platform.account.PlatformAccountRepository;
import io.mrta.simulator.platform.account.PlatformRole;
import io.mrta.simulator.platform.audit.PlatformAuditService;
import io.mrta.simulator.platform.auth.PlatformPrincipal;
import io.mrta.simulator.platform.mail.MailDispatcher;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/**
 * Platform administration (Platform Administrator role only; SecurityConfig also guards /api/v1/admin/**): who has an
 * account, what the installation holds, and account status and roles. It deliberately has no way into a trainee's
 * environment: an administrator sees counts and sizes, never simulated data. Every change is audited. There is always at
 * least one active administrator: the last one can't be disabled, demoted or deleted.
 */
@Service
public class PlatformAdminService {

    public record AccountRow(UUID id, String email, String displayName, String role, boolean emailVerified, boolean disabled, Instant createdAt,
            long environments, long snapshotBytes, Instant lastSignIn, Instant lastActivity, Instant retentionAppliesFrom, boolean retentionExempt) {
    }

    /** guests: live guest demos (a count only; guests are not listed as accounts). */
    public record Overview(long accounts, long admins, long unverified, long disabled, Map<String, Long> environmentsByStatus, long snapshots,
            long snapshotBytes, long mailPending, long mailFailed, boolean smtpConfigured, long guests) {
    }

    private final PlatformAccountRepository accounts;
    private final PlatformAuditService audit;
    private final JdbcClient jdbc;
    private final MailDispatcher mail;

    public PlatformAdminService(PlatformAccountRepository accounts, PlatformAuditService audit, JdbcClient jdbc, MailDispatcher mail) {
        this.accounts = accounts;
        this.audit = audit;
        this.jdbc = jdbc;
        this.mail = mail;
    }

    private static void requireAdmin(PlatformPrincipal p) {
        if (!p.isPlatformAdmin()) throw new ApiException(org.springframework.http.HttpStatus.FORBIDDEN, "forbidden", "Platform Administrators only");
    }

    @Transactional(readOnly = true)
    public List<AccountRow> accounts(PlatformPrincipal p) {
        requireAdmin(p);
        return jdbc.sql("""
                SELECT a.id, a.email, a.display_name, a.role, a.email_verified_at IS NOT NULL, a.disabled_at IS NOT NULL, a.created_at,
                  (SELECT count(*) FROM training_environment e WHERE e.owner_account_id = a.id),
                  (SELECT coalesce(sum(s.size_bytes), 0) FROM environment_snapshot s JOIN training_environment e ON e.id = s.environment_id
                     WHERE e.owner_account_id = a.id),
                  (SELECT max(ev.occurred_at) FROM platform_audit_event ev WHERE ev.actor_account_id = a.id AND ev.action = 'LOGIN' AND ev.success),
                  a.last_activity_at, a.retention_applies_from, a.retention_exempt
                FROM platform_account a WHERE a.deleted_at IS NULL AND a.role <> 'GUEST' ORDER BY a.created_at""")
                .query((rs, i) -> new AccountRow(rs.getObject(1, UUID.class), rs.getString(2), rs.getString(3), rs.getString(4), rs.getBoolean(5),
                        rs.getBoolean(6), rs.getTimestamp(7).toInstant(), rs.getLong(8), rs.getLong(9), instant(rs.getTimestamp(10)),
                        instant(rs.getTimestamp(11)), instant(rs.getTimestamp(12)), rs.getBoolean(13)))
                .list();
    }

    private static Instant instant(java.sql.Timestamp t) {
        return t == null ? null : t.toInstant();
    }

    @Transactional(readOnly = true)
    public Overview overview(PlatformPrincipal p) {
        requireAdmin(p);
        long live = count("SELECT count(*) FROM platform_account WHERE deleted_at IS NULL AND role <> 'GUEST'");
        Map<String, Long> byStatus = new java.util.TreeMap<>();
        jdbc.sql("SELECT kind || ' ' || status, count(*) FROM training_environment GROUP BY 1").query((rs, i) -> byStatus.put(rs.getString(1), rs.getLong(2))).list();
        return new Overview(live, accounts.countLiveAdmins(),
                count("SELECT count(*) FROM platform_account WHERE deleted_at IS NULL AND email_verified_at IS NULL"),
                count("SELECT count(*) FROM platform_account WHERE deleted_at IS NULL AND disabled_at IS NOT NULL"), byStatus,
                count("SELECT count(*) FROM environment_snapshot"), count("SELECT coalesce(sum(size_bytes), 0) FROM environment_snapshot"),
                count("SELECT count(*) FROM platform_mail_outbox WHERE status = 'PENDING'"),
                count("SELECT count(*) FROM platform_mail_outbox WHERE status = 'FAILED'"), mail.smtpConfigured(),
                count("SELECT count(*) FROM platform_account WHERE deleted_at IS NULL AND role = 'GUEST'"));
    }

    private long count(String sql) {
        return jdbc.sql(sql).query(Long.class).single();
    }

    private PlatformAccount target(PlatformPrincipal p, UUID id) {
        requireAdmin(p);
        // Guests aren't managed here (they expire on their own, and can never become administrators).
        return accounts.findById(id).filter(a -> a.getDeletedAt() == null && !a.isGuest()).orElseThrow(() -> ApiException.notFound("Account"));
    }

    private void keepOneAdmin(PlatformAccount a, String what) {
        if (a.getRole() == PlatformRole.PLATFORM_ADMIN && a.getDisabledAt() == null && accounts.countLiveAdmins() <= 1) {
            throw ApiException.conflict("last_admin", "This is the only active Platform Administrator: it can't be " + what + ".");
        }
    }

    /** Disables sign-in and ends the account's sessions. Its environments are kept (and stop being simulated when idle). */
    @Transactional
    public AccountRow setDisabled(PlatformPrincipal p, UUID id, boolean disabled) {
        PlatformAccount a = target(p, id);
        if (a.getId().equals(p.accountId())) throw ApiException.conflict("own_account", "You can't disable your own account");
        if (disabled && a.getDisabledAt() == null) {
            keepOneAdmin(a, "disabled");
            a.disable(Instant.now());
        } else if (!disabled && a.getDisabledAt() != null) {
            a.enable();
        }
        accounts.save(a);
        audit.record(p.accountId(), disabled ? "ACCOUNT_DISABLED" : "ACCOUNT_ENABLED", "PlatformAccount", id.toString(), true, null, null);
        return row(p, id);
    }

    @Transactional
    public AccountRow setRole(PlatformPrincipal p, UUID id, PlatformRole role) {
        PlatformAccount a = target(p, id);
        if (role == PlatformRole.GUEST) throw ApiException.badRequest("invalid_role", "An account can't be made a guest");
        if (a.getRole() == role) return row(p, id);
        if (role != PlatformRole.PLATFORM_ADMIN) keepOneAdmin(a, "demoted");
        a.changeRole(role);
        accounts.save(a);
        audit.record(p.accountId(), "ACCOUNT_ROLE_CHANGED", "PlatformAccount", id.toString(), true, null, role.name());
        return row(p, id);
    }

    private AccountRow row(PlatformPrincipal p, UUID id) {
        accounts.flush();
        return accounts(p).stream().filter(r -> r.id().equals(id)).findFirst().orElseThrow();
    }

    /**
     * First-administrator bootstrap (command line only: scripts/migration/run-tool.sh grant-platform-admin). Promotes an
     * existing, live account; used when the installation has no administrator yet, or to add one from the server.
     */
    @Transactional
    public void grantFromCommandLine(String email) {
        PlatformAccount a = accounts.findLiveByEmail(io.mrta.simulator.platform.auth.AuthService.normalizeEmail(email))
                .filter(x -> !x.isGuest())
                .orElseThrow(() -> new IllegalArgumentException("No live platform account with that email address: register it first"));
        if (a.getRole() == PlatformRole.PLATFORM_ADMIN) return;
        a.changeRole(PlatformRole.PLATFORM_ADMIN);
        accounts.save(a);
        audit.record(null, "ACCOUNT_ROLE_CHANGED", "PlatformAccount", a.getId().toString(), true, null, "PLATFORM_ADMIN (command line)");
    }
}
