package io.mrta.simulator.organization;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.common.tenancy.EnvironmentContext;
import io.mrta.simulator.environments.EnvironmentService;
import io.mrta.simulator.organization.OrganizationMigrationService.ApplyResult;
import io.mrta.simulator.organization.OrganizationMigrationService.MigrationException;
import io.mrta.simulator.organization.OrganizationMigrationService.Plan;
import io.mrta.simulator.organization.OrganizationService.OrgIdentity;
import io.mrta.simulator.platform.audit.PlatformAuditService;
import io.mrta.simulator.platform.auth.PlatformPrincipal;
import io.mrta.simulator.snapshots.SnapshotService;
import java.util.UUID;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

/**
 * Environment customization (§11): the owner renames the simulated organization of one of their environments. The
 * legacy app did this for its single database from the command line (npm run org:migrate, with a file backup first);
 * here it is per environment: a safety snapshot first, then the migration and its verification in one transaction
 * scoped to that environment. Nothing in any other environment is read or written.
 */
@Service
public class EnvironmentCustomizationService {

    private static final Logger log = LoggerFactory.getLogger(EnvironmentCustomizationService.class);

    private final EnvironmentService environments;
    private final SnapshotService snapshots;
    private final OrganizationMigrationService migration;
    private final PlatformAuditService audit;
    private final JdbcClient jdbc;
    private final TransactionTemplate tx;
    private final TransactionTemplate readOnly;

    public EnvironmentCustomizationService(EnvironmentService environments, SnapshotService snapshots, OrganizationMigrationService migration,
            PlatformAuditService audit, JdbcClient jdbc, PlatformTransactionManager txManager) {
        this.environments = environments;
        this.snapshots = snapshots;
        this.migration = migration;
        this.audit = audit;
        this.jdbc = jdbc;
        this.tx = new TransactionTemplate(txManager);
        this.readOnly = new TransactionTemplate(txManager);
        this.readOnly.setReadOnly(true);
    }

    /** The preview: what would change, conflicts, and what is kept. Writes nothing. */
    public Plan preview(UUID environmentId, PlatformPrincipal principal, OrgIdentity target) {
        environments.requireUsable(environmentId, principal);
        try (var scope = EnvironmentContext.enter(environmentId)) {
            return readOnly.execute(s -> migration.plan(target));
        }
    }

    public ApplyResult apply(UUID environmentId, PlatformPrincipal principal, OrgIdentity target) {
        environments.requireUsable(environmentId, principal);
        Plan plan = preview(environmentId, principal, target);
        if (plan.noop()) throw ApiException.conflict("nothing_to_change", "The new identity is the same as the current one");
        if (!plan.conflicts().isEmpty()) {
            throw ApiException.conflict("customization_conflicts", "The customization can't be applied: " + String.join(" ", plan.conflicts()));
        }
        var safety = snapshots.safetyBefore(environmentId, principal, "Before renaming to " + abbreviate(OrganizationMigrationService.normalize(target).name()));
        String backupRef = "safety snapshot " + safety.snapshot().id();
        ApplyResult result;
        try (var scope = EnvironmentContext.enter(environmentId)) {
            result = tx.execute(s -> {
                // Serializes with restores, resets and other customizations of this environment.
                jdbc.sql("SELECT id FROM training_environment WHERE id = ? FOR UPDATE").param(environmentId).query(UUID.class).single();
                ApplyResult r = migration.apply(target, backupRef, safety.sha256(), principal.displayName());
                // Background jobs that started against the old identity are fenced, as after a restore.
                jdbc.sql("UPDATE training_environment SET epoch = epoch + 1 WHERE id = ?").param(environmentId).update();
                return r;
            });
        } catch (MigrationException e) {
            audit.record(principal.accountId(), "ENVIRONMENT_CUSTOMIZED", "TrainingEnvironment", environmentId.toString(), false, null, e.getMessage());
            throw ApiException.conflict("customization_failed", e.getMessage());
        }
        audit.record(principal.accountId(), "ENVIRONMENT_CUSTOMIZED", "TrainingEnvironment", environmentId.toString(), true, null,
                result.plan().from().name() + " → " + result.plan().to().name() + " (" + result.plan().counts().get("totalFieldChanges") + " field(s); " + backupRef + ")");
        log.info("Customized environment {}: {} field(s) changed", environmentId, result.plan().counts().get("totalFieldChanges"));
        return result;
    }

    private static String abbreviate(String s) {
        String t = s == null ? "" : s.strip();
        return t.length() > 50 ? t.substring(0, 49) + "…" : t;
    }
}
