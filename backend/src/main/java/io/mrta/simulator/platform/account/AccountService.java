package io.mrta.simulator.platform.account;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.environments.EnvironmentService;
import io.mrta.simulator.environments.TrainingEnvironment;
import io.mrta.simulator.platform.audit.PlatformAuditService;
import io.mrta.simulator.platform.auth.AuthService;
import io.mrta.simulator.platform.auth.LoginRateLimiter;
import io.mrta.simulator.platform.auth.PlatformPrincipal;
import io.mrta.simulator.snapshots.SnapshotService;
import java.time.Instant;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

/** The signed-in person's own account: settings and deletion. */
@Service
public class AccountService {

    public static final String DELETE_CONFIRMATION = "DELETE";

    private final PlatformAccountRepository accounts;
    private final AuthService auth;
    private final EnvironmentService environments;
    private final SnapshotService snapshots;
    private final io.mrta.simulator.platform.auth.PlatformSessions sessions;
    private final PlatformAuditService audit;
    private final LoginRateLimiter limiter;
    private final TransactionTemplate tx;

    public AccountService(PlatformAccountRepository accounts, AuthService auth, EnvironmentService environments, SnapshotService snapshots,
            PlatformAuditService audit, LoginRateLimiter limiter, PlatformTransactionManager txManager, io.mrta.simulator.platform.auth.PlatformSessions sessions) {
        this.sessions = sessions;
        this.accounts = accounts;
        this.auth = auth;
        this.environments = environments;
        this.snapshots = snapshots;
        this.audit = audit;
        this.limiter = limiter;
        this.tx = new TransactionTemplate(txManager);
    }

    private PlatformAccount live(PlatformPrincipal p) {
        return accounts.findById(p.accountId()).filter(PlatformAccount::canSignIn)
                .orElseThrow(() -> new ApiException(HttpStatus.UNAUTHORIZED, "unauthenticated", "Sign in again"));
    }

    public PlatformAccount get(PlatformPrincipal p) {
        return live(p);
    }

    public PlatformAccount rename(PlatformPrincipal p, String displayName) {
        String name = displayName == null ? "" : displayName.strip();
        if (name.isEmpty() || name.length() > 80 || name.chars().anyMatch(c -> c < 0x20 || c == '<' || c == '>')) {
            throw ApiException.badRequest("invalid_display_name", "Your name must be 1 to 80 characters, without < or >");
        }
        PlatformAccount a = tx.execute(s -> {
            PlatformAccount acc = live(p);
            acc.rename(name);
            return accounts.save(acc);
        });
        audit.record(p.accountId(), "ACCOUNT_RENAMED", "PlatformAccount", p.accountId().toString(), true, null, null);
        return a;
    }

    /**
     * Deletes the caller's account: needs the password and the word DELETE. Every environment the account owns is deleted
     * first (with its snapshots), then the account is anonymized and every session ends. The last Platform Administrator
     * can't delete their account (make someone else an administrator first). Platform audit history is kept.
     */
    public void delete(PlatformPrincipal p, String password, String confirmation, String remoteAddr) {
        if (!limiter.tryAcquire("password:account:" + p.accountId(), 10)) {
            throw new ApiException(HttpStatus.TOO_MANY_REQUESTS, "rate_limited", "Too many attempts. Try again later.");
        }
        PlatformAccount a = live(p);
        if (!auth.passwordMatches(a, password)) {
            audit.record(p.accountId(), "ACCOUNT_DELETED", "PlatformAccount", p.accountId().toString(), false, remoteAddr, "wrong password");
            throw ApiException.badRequest("invalid_current_password", "Your password is incorrect");
        }
        if (!DELETE_CONFIRMATION.equals(confirmation)) {
            throw ApiException.badRequest("confirmation_mismatch", "Type DELETE to confirm");
        }
        if (a.getRole() == PlatformRole.PLATFORM_ADMIN && accounts.countLiveAdmins() <= 1) {
            throw ApiException.conflict("last_admin", "You are the only Platform Administrator. Make someone else an administrator first.");
        }
        int deleted = 0;
        for (TrainingEnvironment env : environments.listOwned(p)) {
            snapshots.deleteEnvironment(env.getId(), p, env.getName());
            deleted++;
        }
        String hash = auth.unusableHash();
        tx.executeWithoutResult(s -> {
            PlatformAccount acc = live(p);
            acc.anonymizeAndDelete(Instant.now(), hash);
            accounts.save(acc);
        });
        sessions.revokeAll(p.accountId()); // stored sessions go too (the epoch bump already ended them)
        audit.record(p.accountId(), "ACCOUNT_DELETED", "PlatformAccount", p.accountId().toString(), true, remoteAddr, deleted + " environment(s) deleted");
    }
}
