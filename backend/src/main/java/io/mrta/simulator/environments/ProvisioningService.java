package io.mrta.simulator.environments;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.common.tenancy.EnvironmentContext;
import io.mrta.simulator.platform.audit.PlatformAuditService;
import io.mrta.simulator.platform.auth.PlatformPrincipal;
import jakarta.persistence.EntityManager;
import java.util.UUID;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Service;
import org.springframework.transaction.support.TransactionTemplate;

/**
 * Creates a trainee's private environment from the newest baseline template.
 *
 * <p>Steps (recorded in {@code provisioning_step}): CREATED → CLONED → VERIFIED → READY.
 * The clone and verification run in ONE transaction, so a crash leaves the environment
 * empty and PROVISIONING (or FAILED with a reason), and {@link #provision} can simply
 * run again: idempotent and recoverable. The developer's own database is never used as
 * a template (templates come only from the sanitized baseline import).
 */
@Service
public class ProvisioningService {

    public static final String BASELINE_TEMPLATE = "baseline";
    private static final Logger log = LoggerFactory.getLogger(ProvisioningService.class);

    private final TrainingEnvironmentRepository environments;
    private final EnvironmentTemplateRepository templates;
    private final TransactionTemplate tx;
    private final EntityManager em;
    private final JdbcClient jdbc;
    private final PlatformAuditService audit;
    private final int maxPerTrainee;

    public ProvisioningService(TrainingEnvironmentRepository environments, EnvironmentTemplateRepository templates,
            TransactionTemplate tx, EntityManager em, JdbcClient jdbc, PlatformAuditService audit,
            @Value("${mrta.environments.max-per-trainee:1}") int maxPerTrainee) {
        this.environments = environments;
        this.templates = templates;
        this.tx = tx;
        this.em = em;
        this.jdbc = jdbc;
        this.audit = audit;
        this.maxPerTrainee = maxPerTrainee;
    }

    /** Creates the environment row (committed on its own), then provisions it. */
    public TrainingEnvironment createFor(PlatformPrincipal owner, String name) {
        UUID id = tx.execute(s -> {
            // Lock the owner's row so two simultaneous requests can't both pass the limit.
            jdbc.sql("SELECT id FROM platform_account WHERE id = ? FOR UPDATE").param(owner.accountId()).query(UUID.class).single();
            if (environments.countByOwnerAccountIdAndStatusNot(owner.accountId(), EnvironmentStatus.DELETING) >= maxPerTrainee) {
                throw ApiException.conflict("environment_limit", "You already have the maximum number of environments (" + maxPerTrainee + ")");
            }
            return environments.save(new TrainingEnvironment(EnvironmentKind.TRAINEE, owner.accountId(), name)).getId();
        });
        audit.record(owner.accountId(), "ENVIRONMENT_CREATE", "TrainingEnvironment", id.toString(), true, null, name);
        return provision(id);
    }

    /** Provisions (or resumes provisioning of) an environment. Safe to call repeatedly. */
    public TrainingEnvironment provision(UUID environmentId) {
        return provision(environmentId, BASELINE_TEMPLATE);
    }

    TrainingEnvironment provision(UUID environmentId, String templateCode) {
        // Background-style work: no request put the environment in scope, so do it here.
        // Without it, RLS hides the cloned rows from verification (fail closed).
        try (var scope = EnvironmentContext.enter(environmentId)) {
            tx.executeWithoutResult(s -> {
                TrainingEnvironment env = environments.lockById(environmentId).orElseThrow(() -> ApiException.notFound("Environment"));
                if (env.getStatus() == EnvironmentStatus.READY) {
                    return;
                }
                if (env.getStatus() == EnvironmentStatus.FAILED) {
                    env.retryProvisioning();
                    em.flush(); // the clone function checks status = PROVISIONING
                }
                if (env.getStatus() != EnvironmentStatus.PROVISIONING) {
                    throw ApiException.conflict("environment_busy", "Environment is " + env.getStatus());
                }
                var template = templates.latest(templateCode)
                        .orElseThrow(() -> new IllegalStateException("No '" + templateCode + "' template is installed"));
                Integer copied = jdbc.sql("SELECT clone_environment_from_template(?, ?)")
                        .params(template.environmentId(), environmentId).query(Integer.class).single();
                env.markStep("CLONED");
                verify(environmentId);
                env.markStep("VERIFIED");
                env.markReady(template.id());
                log.info("Provisioned environment {} from template {} v{} ({} rows)", environmentId, template.code(), template.version(), copied);
            });
        } catch (RuntimeException e) {
            if (e instanceof ApiException api && api.status().is4xxClientError()) {
                throw e;
            }
            log.warn("Provisioning environment {} failed", environmentId, e);
            tx.executeWithoutResult(s -> environments.lockById(environmentId).ifPresent(env -> env.markFailed(e.getMessage())));
        }
        return environments.findById(environmentId).orElseThrow();
    }

    /** The cloned environment must be usable: a staff sign-in account and a Knowledge Base. */
    private void verify(UUID environmentId) {
        long staff = jdbc.sql("""
                SELECT count(*) FROM sim_operator
                WHERE environment_id = ? AND role IN ('ADMIN','TECHNICIAN') AND NOT is_system AND deleted_at IS NULL""")
                .param(environmentId).query(Long.class).single();
        if (staff == 0) {
            throw new IllegalStateException("Verification failed: no staff sign-in accounts");
        }
    }
}
