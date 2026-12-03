package io.mrta.simulator.simidentity;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.common.tenancy.EnvironmentContext;
import io.mrta.simulator.simaudit.SimAuditService;
import java.util.Optional;
import java.util.UUID;
import org.springframework.http.HttpStatus;
import org.springframework.security.crypto.bcrypt.BCryptPasswordEncoder;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/**
 * Simulated sign-in: the second, inner session (D2). It lives in the platform HTTP
 * session under a per-environment key, so signing in to a simulated account never
 * touches the platform login, and disabling a simulated account only ends the simulated session.
 *
 * <p>Passwords are bcrypt, the same as the legacy bcryptjs hashes ($2a/$2b), so imported
 * accounts keep their passwords.
 */
@Service
public class SimSessionService {

    private static final String KEY_PREFIX = "mrta.sim.operator.";

    private final SimOperatorRepository operators;
    private final SimAuditService audit;
    private final io.mrta.simulator.portal.PortalSignInService portal;
    private final org.springframework.jdbc.core.simple.JdbcClient jdbc;
    private final BCryptPasswordEncoder bcrypt = new BCryptPasswordEncoder();
    // Checked when the username doesn't exist, so response time doesn't reveal which usernames do.
    private final String dummyHash = bcrypt.encode(UUID.randomUUID().toString());

    public SimSessionService(SimOperatorRepository operators, SimAuditService audit, org.springframework.jdbc.core.simple.JdbcClient jdbc,
            io.mrta.simulator.portal.PortalSignInService portal) {
        this.portal = portal;
        this.operators = operators;
        this.audit = audit;
        this.jdbc = jdbc;
    }

    @Transactional
    public SimOperator signIn(SessionAttributes session, String username, String password) {
        UUID env = EnvironmentContext.require();
        Optional<SimOperator> found = operators.findByEnvironmentIdAndUsername(env, username);
        boolean passwordOk = bcrypt.matches(password, found.map(SimOperator::getPasswordHash).orElse(dummyHash));
        SimOperator op = found.filter(o -> !refused(o)).orElseThrow(
                () -> new ApiException(HttpStatus.UNAUTHORIZED, "invalid_credentials", "Invalid credentials"));
        if (op.getRole() == SimRole.EMPLOYEE) {
            // Portal logins are gated by the employee's real AD/Entra state; a bad password counts toward AD lockout.
            var outcome = portal.authenticate(op, passwordOk);
            if (!outcome.ok()) throw new ApiException(HttpStatus.valueOf(outcome.status()), "portal_sign_in_refused", outcome.error());
        } else if (!passwordOk) {
            throw new ApiException(HttpStatus.UNAUTHORIZED, "invalid_credentials", "Invalid credentials");
        }
        // Bound to the environment's epoch: a restore or reset ends every simulated session.
        // Bound to the environment's epoch (a restore or reset ends it) and to the sign-in time
        // (sessions_revoked_at ends it: legacy "delete this operator's sessions").
        session.put(KEY_PREFIX + env, op.getId() + "@" + epoch(env) + "@" + System.currentTimeMillis());
        op.setSignedInUntil(java.time.Instant.now().plus(SIGN_IN_TTL));
        return op;
    }

    /** Legacy loginRefused(): archived, disabled, system, or a staff login whose employee was offboarded. */
    private boolean refused(SimOperator o) {
        if (o.signInRefused()) {
            return true;
        }
        if (o.getStaffEmployeeId() == null) {
            return false;
        }
        return jdbc.sql("SELECT employment_status = 'TERMINATED' FROM employee WHERE environment_id = ? AND id = ?")
                .params(o.getEnvironmentId(), o.getStaffEmployeeId()).query(Boolean.class).optional().orElse(false);
    }

    private long epoch(UUID env) {
        return jdbc.sql("SELECT epoch FROM training_environment WHERE id = ?").param(env).query(Long.class).single();
    }

    /** Legacy SESSION_TTL_MS: a staff sign-in counts as current for 12 hours. */
    public static final java.time.Duration SIGN_IN_TTL = java.time.Duration.ofHours(12);

    @Transactional
    public void signOut(SessionAttributes session) {
        UUID env = EnvironmentContext.require();
        Object id = session.get(KEY_PREFIX + env);
        session.remove(KEY_PREFIX + env);
        if (id instanceof String value) operators.findByEnvironmentIdAndId(env, value.split("@")[0]).ifPresent(o -> o.setSignedInUntil(null));
    }

    /**
     * After sessionsRevokedAt was set at revokedAt (own password change), re-stamps this browser's sign-in just after
     * it, so every other sign-in ends and this one stays.
     */
    public void keepCurrent(SessionAttributes session, java.time.Instant revokedAt) {
        UUID env = EnvironmentContext.require();
        Object id = session.get(KEY_PREFIX + env);
        if (!(id instanceof String value)) return;
        String[] parts = value.split("@");
        if (parts.length != 3) return;
        session.put(KEY_PREFIX + env, parts[0] + "@" + parts[1] + "@" + (revokedAt.toEpochMilli() + 1));
    }

    /** A sign-in and when it happened (portal sessions end when the employee's sessions are revoked after it). */
    public record Signed(SimActor actor, java.time.Instant signedInAt) {
    }

    /** The simulated operator signed in to the environment in scope, if still allowed to be. */
    @Transactional(readOnly = true)
    public Optional<SimActor> current(SessionAttributes session) {
        return currentSigned(session).map(Signed::actor);
    }

    @Transactional(readOnly = true)
    public Optional<Signed> currentSigned(SessionAttributes session) {
        if (session == null) {
            return Optional.empty();
        }
        UUID env = EnvironmentContext.require();
        Object id = session.get(KEY_PREFIX + env);
        if (!(id instanceof String value)) {
            return Optional.empty();
        }
        String[] parts = value.split("@");
        if (parts.length != 3 || !parts[1].equals(String.valueOf(epoch(env)))) {
            return Optional.empty();
        }
        String operatorId = parts[0];
        java.time.Instant signedInAt = java.time.Instant.ofEpochMilli(Long.parseLong(parts[2]));
        // Re-checked on every request: a disabled or deleted account has no valid session.
        return operators.findByEnvironmentIdAndId(env, operatorId)
                .filter(o -> !refused(o))
                .filter(o -> o.getSessionsRevokedAt() == null || o.getSessionsRevokedAt().isBefore(signedInAt))
                .map(o -> new Signed(new SimActor(env, o.getId(), o.getUsername(), o.getDisplayName(), o.getRole()), signedInAt));
    }

    /** Legacy staffAccessDenial for EMPLOYEE accounts: audited, then 403. */
    public void requireStaff(SimActor actor) {
        if (actor.role() == SimRole.EMPLOYEE) {
            audit.logIndependently(actor, "PERMISSION_DENIED", "Authorization", null,
                    "Employee portal account " + actor.username() + " attempted a staff operation", false, null);
            throw ApiException.forbidden("This account can only use the self-service portal.");
        }
    }

    /** Legacy requireOperator("ADMIN"): a denial is audited, then refused with 403. */
    public void requireAdmin(SimActor actor, String what) {
        if (!actor.isAdmin()) {
            audit.logIndependently(actor, "PERMISSION_DENIED", "Authorization", null,
                    "Technician " + actor.username() + " attempted an admin-only operation", false, null);
            throw ApiException.forbidden("Administrator privileges required");
        }
    }
}
