package io.mrta.simulator.platform.guest;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.common.tenancy.EnvironmentContext;
import io.mrta.simulator.environments.EnvironmentStatus;
import io.mrta.simulator.environments.ProvisioningService;
import io.mrta.simulator.environments.TrainingEnvironment;
import io.mrta.simulator.platform.account.PlatformAccount;
import io.mrta.simulator.platform.account.PlatformAccountRepository;
import io.mrta.simulator.platform.audit.PlatformAuditService;
import io.mrta.simulator.platform.auth.AuthService;
import io.mrta.simulator.platform.auth.PlatformPrincipal;
import io.mrta.simulator.platform.retention.AccountCleanupService;
import io.mrta.simulator.simidentity.SessionAttributes;
import io.mrta.simulator.simidentity.SimAdminSetupService;
import io.mrta.simulator.simidentity.SimSessionService;
import java.security.SecureRandom;
import java.sql.Timestamp;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.Base64;
import java.util.UUID;
import java.util.concurrent.Semaphore;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

/**
 * "Try Guest Demo": a temporary, fully separate platform account (role GUEST, no address, no password) with its own
 * environment cloned from the current baseline, signed straight into the simulator as that environment's administrator.
 * No two guests share anything: each click creates a new account and a new environment. Everything is deleted
 * {@code ttl} (24 hours) after creation by the account cleanup, or at once when the guest ends the demo.
 *
 * <p>Resource protection, for a small server: a proof of work per demo (GuestChallenges), a per-address and a global
 * hourly creation limit, a maximum of live guest demos, a database size ceiling, and at most
 * {@code max-concurrent-provisioning} demos being created at once. When any limit is reached the answer is the same
 * generic "busy, try later" (it never says how many demos or users there are); only the per-address limit says it's about
 * this visitor.
 */
@Service
public class GuestService {

    private static final Logger log = LoggerFactory.getLogger(GuestService.class);
    static final String BUSY = "The guest demo is busy right now. Please try again in a little while, or create a free account.";

    public record Started(UUID accountId, UUID environmentId, Instant expiresAt, PlatformPrincipal principal) {
    }

    private final GuestChallenges challenges;
    private final PlatformAccountRepository accounts;
    private final ProvisioningService provisioning;
    private final SimAdminSetupService simAdmin;
    private final SimSessionService simSessions;
    private final AccountCleanupService cleanup;
    private final PlatformAuditService audit;
    private final AuthService auth;
    private final JdbcClient jdbc;
    private final TransactionTemplate tx;
    private final Clock clock;
    private final Semaphore provisioningSlots;
    private final SecureRandom random = new SecureRandom();
    private final io.mrta.simulator.platform.auth.LoginRateLimiter resumeLimiter = new io.mrta.simulator.platform.auth.LoginRateLimiter(Duration.ofHours(1));
    private final io.mrta.simulator.environments.EnvironmentService environments;

    private final boolean enabled;
    private final Duration ttl;
    private final int maxActive;
    private final int perAddressPerHour;
    private final int globalPerHour;
    private final long maxDatabaseBytes;

    public GuestService(GuestChallenges challenges, PlatformAccountRepository accounts, ProvisioningService provisioning,
            SimAdminSetupService simAdmin, SimSessionService simSessions, AccountCleanupService cleanup, PlatformAuditService audit,
            AuthService auth, JdbcClient jdbc, PlatformTransactionManager txManager, Clock clock,
            @Value("${mrta.guests.enabled:true}") boolean enabled, @Value("${mrta.guests.ttl:P1D}") Duration ttl,
            @Value("${mrta.guests.max-active:20}") int maxActive, @Value("${mrta.guests.per-address-per-hour:3}") int perAddressPerHour,
            @Value("${mrta.guests.global-per-hour:30}") int globalPerHour,
            @Value("${mrta.guests.max-database-bytes:10737418240}") long maxDatabaseBytes,
            @Value("${mrta.guests.max-concurrent-provisioning:2}") int maxConcurrent,
            io.mrta.simulator.environments.EnvironmentService environments) {
        this.environments = environments;
        this.challenges = challenges;
        this.accounts = accounts;
        this.provisioning = provisioning;
        this.simAdmin = simAdmin;
        this.simSessions = simSessions;
        this.cleanup = cleanup;
        this.audit = audit;
        this.auth = auth;
        this.jdbc = jdbc;
        this.tx = new TransactionTemplate(txManager);
        this.clock = clock;
        this.enabled = enabled;
        this.ttl = ttl;
        this.maxActive = maxActive;
        this.perAddressPerHour = perAddressPerHour;
        this.globalPerHour = globalPerHour;
        this.maxDatabaseBytes = maxDatabaseBytes;
        this.provisioningSlots = new Semaphore(Math.max(1, maxConcurrent));
    }

    public boolean enabled() {
        return enabled;
    }

    public Duration ttl() {
        return ttl;
    }

    public GuestChallenges.Challenge challenge() {
        if (!enabled) throw unavailable();
        return challenges.issue();
    }

    private static ApiException busy() {
        return new ApiException(HttpStatus.SERVICE_UNAVAILABLE, "guest_capacity", BUSY);
    }

    private static ApiException unavailable() {
        return new ApiException(HttpStatus.SERVICE_UNAVAILABLE, "guest_disabled", "The guest demo isn't available on this server.");
    }

    /**
     * Creates a guest and its environment and signs it into the environment's simulated administrator ({@code session}
     * is this browser's session; the caller then signs the platform session in). Throws if a limit is reached, the proof
     * of work is wrong, or provisioning fails (nothing is left behind in that case).
     */
    public Started start(String challenge, String solution, String remoteAddr, java.util.function.Supplier<SessionAttributes> session) {
        if (!enabled) throw unavailable();
        if (!challenges.redeem(challenge, solution)) {
            throw ApiException.badRequest("invalid_challenge", "The verification step expired. Please try again.");
        }
        Instant now = clock.instant();
        Timestamp hourAgo = Timestamp.from(now.minus(Duration.ofHours(1)));
        long fromAddress = jdbc.sql("SELECT count(*) FROM platform_audit_event WHERE action = 'GUEST_CREATED' AND remote_addr = ? AND occurred_at > ?")
                .params(remoteAddr, hourAgo).query(Long.class).single();
        if (fromAddress >= perAddressPerHour) {
            throw new ApiException(HttpStatus.TOO_MANY_REQUESTS, "guest_rate_limited",
                    "You've started several guest demos recently. Please try again later, or create a free account.");
        }
        if (maxDatabaseBytes > 0 && jdbc.sql("SELECT pg_database_size(current_database())").query(Long.class).single() > maxDatabaseBytes) {
            log.warn("Guest demo refused: the database is above mrta.guests.max-database-bytes");
            throw busy();
        }
        if (!provisioningSlots.tryAcquire()) throw busy();
        try {
            PlatformAccount guest = tx.execute(s -> {
                // One creation decision at a time, so concurrent clicks can't overshoot the limits.
                jdbc.sql("SELECT pg_advisory_xact_lock(hashtext('mrta.guest.create'))").query(Object.class).optional();
                long active = jdbc.sql("SELECT count(*) FROM platform_account WHERE role = 'GUEST' AND deleted_at IS NULL").query(Long.class).single();
                long lastHour = jdbc.sql("SELECT count(*) FROM platform_audit_event WHERE action = 'GUEST_CREATED' AND occurred_at > ?")
                        .param(hourAgo).query(Long.class).single();
                if (active >= maxActive || lastHour >= globalPerHour) throw busy();
                PlatformAccount a = accounts.saveAndFlush(PlatformAccount.guest(now, ttl, auth.unusableHash()));
                audit.record(a.getId(), "GUEST_CREATED", "PlatformAccount", a.getId().toString(), true, remoteAddr, null);
                return a;
            });
            PlatformPrincipal principal = new PlatformPrincipal(guest.getId(), guest.getEmail(), guest.getDisplayName(), guest.getRole());
            try {
                TrainingEnvironment env = provisioning.createFor(principal, "Guest demo");
                if (env.getStatus() != EnvironmentStatus.READY) throw new IllegalStateException("guest environment is " + env.getStatus());
                signIntoSimulator(principal, env.getId(), session.get());
                log.info("Guest demo started (expires {})", guest.getExpiresAt());
                return new Started(guest.getId(), env.getId(), guest.getExpiresAt(), principal);
            } catch (RuntimeException e) {
                log.warn("Guest demo couldn't be created ({}); removing it", e.getClass().getSimpleName());
                endNow(guest.getId());
                throw busy();
            }
        } finally {
            provisioningSlots.release();
        }
    }

    /**
     * Signs this browser back into the guest's OWN environment as its simulated administrator, without the guest ever
     * knowing a password: the administrator gets a fresh random password (re-enabled if the guest disabled it in the
     * simulator) through the normal audited path, and the session signs in with it. Only for a guest, only for the
     * environment it owns (the usual ownership check); at most 30 times an hour per guest.
     */
    public UUID resumeSimulator(PlatformPrincipal principal, SessionAttributes session) {
        if (!principal.isGuest()) throw new ApiException(HttpStatus.FORBIDDEN, "not_a_guest", "Only a guest demo can do this");
        if (!resumeLimiter.tryAcquire("guest-resume:" + principal.accountId(), 30)) {
            throw new ApiException(HttpStatus.TOO_MANY_REQUESTS, "rate_limited", "Too many attempts. Try again later.");
        }
        UUID env = environments.listOwned(principal).stream().map(TrainingEnvironment::getId).findFirst()
                .orElseThrow(() -> ApiException.notFound("Environment"));
        try {
            signIntoSimulator(principal, env, session);
        } catch (ApiException e) {
            if (e.status().is4xxClientError() && "invalid_credentials".equals(e.code())) {
                // The demo's administrator was archived or its employee offboarded inside the simulator.
                throw ApiException.conflict("demo_admin_unavailable",
                        "The demo's administrator account can't sign in any more (it was removed or offboarded in the simulator). End the demo and start a new one.");
            }
            throw e;
        }
        return env;
    }

    private void signIntoSimulator(PlatformPrincipal principal, UUID environmentId, SessionAttributes session) {
        String password = randomPassword();
        var admin = simAdmin.setPassword(environmentId, principal, password);
        try (var scope = EnvironmentContext.enter(environmentId)) {
            simSessions.signIn(session, admin.username(), password);
        }
    }

    /** Ends a guest demo at once: the guest, its environment and its sessions are deleted (the cleanup's own path). */
    public void endNow(UUID guestId) {
        jdbc.sql("UPDATE platform_account SET expires_at = least(expires_at, ?) WHERE id = ? AND role = 'GUEST'")
                .params(Timestamp.from(clock.instant()), guestId).update();
        cleanup.deleteGuestNow(guestId);
    }

    /** A random simulated-administrator password (the guest is signed in with it; they never need to type it). */
    private String randomPassword() {
        byte[] b = new byte[18];
        random.nextBytes(b);
        return "Gd-" + Base64.getUrlEncoder().withoutPadding().encodeToString(b) + "!9a";
    }
}
