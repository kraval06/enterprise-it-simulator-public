package io.mrta.simulator.simidentity;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.common.tenancy.EnvironmentContext;
import io.mrta.simulator.environments.EnvironmentService;
import io.mrta.simulator.platform.audit.PlatformAuditService;
import io.mrta.simulator.platform.auth.PlatformPrincipal;
import java.util.UUID;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.security.crypto.bcrypt.BCryptPasswordEncoder;
import org.springframework.stereotype.Service;
import org.springframework.transaction.support.TransactionTemplate;

/**
 * The environment owner's control over the simulated organization's primary administrator
 * (the oldest non-system ADMIN sign-in). New environments start with an unusable password:
 * the trainee chooses it here. It also works as break-glass recovery: a trainee who disables
 * or forgets their simulated admin can always restore access from the platform side. It
 * re-enables a disabled login, but never touches AD state, which stays part of the simulation.
 */
@Service
public class SimAdminSetupService {

    public record Status(String username, String displayName, boolean passwordSet, boolean signInAllowed) {
    }

    private final EnvironmentService environments;
    private final JdbcClient jdbc;
    private final TransactionTemplate tx;
    private final PlatformAuditService audit;
    private final BCryptPasswordEncoder bcrypt = new BCryptPasswordEncoder(10);

    public SimAdminSetupService(EnvironmentService environments, JdbcClient jdbc, TransactionTemplate tx, PlatformAuditService audit) {
        this.environments = environments;
        this.jdbc = jdbc;
        this.tx = tx;
        this.audit = audit;
    }

    private record Row(String id, String username, String displayName, String hash, boolean disabled) {
    }

    private Row primaryAdmin(UUID env) {
        return jdbc.sql("""
                SELECT id, username, display_name, password_hash, disabled_at IS NOT NULL FROM sim_operator
                WHERE environment_id = ? AND role = 'ADMIN' AND NOT is_system AND deleted_at IS NULL
                ORDER BY created_at, id LIMIT 1""").param(env)
                .query((rs, i) -> new Row(rs.getString(1), rs.getString(2), rs.getString(3), rs.getString(4), rs.getBoolean(5)))
                .optional().orElseThrow(() -> ApiException.conflict("no_admin", "This environment has no administrator sign-in"));
    }

    public Status status(UUID environmentId, PlatformPrincipal owner) {
        environments.requireUsable(environmentId, owner);
        try (var scope = EnvironmentContext.enter(environmentId)) {
            Row r = tx.execute(s -> primaryAdmin(environmentId));
            return new Status(r.username(), r.displayName(), r.hash().startsWith("$2"), !r.disabled());
        }
    }

    public Status setPassword(UUID environmentId, PlatformPrincipal owner, String password) {
        environments.requireUsable(environmentId, owner);
        SimPasswordPolicy.require(password);
        try (var scope = EnvironmentContext.enter(environmentId)) {
            Row r = tx.execute(s -> {
                Row admin = primaryAdmin(environmentId);
                jdbc.sql("UPDATE sim_operator SET password_hash = ?, disabled_at = NULL, must_change_password = false WHERE environment_id = ? AND id = ?")
                        .params(bcrypt.encode(password), environmentId, admin.id()).update();
                return admin;
            });
            audit.record(owner.accountId(), "SIM_ADMIN_PASSWORD_SET", "TrainingEnvironment", environmentId.toString(), true, null, r.username());
            return new Status(r.username(), r.displayName(), true, true);
        }
    }
}
