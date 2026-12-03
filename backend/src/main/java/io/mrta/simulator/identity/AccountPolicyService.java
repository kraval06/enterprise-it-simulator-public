package io.mrta.simulator.identity;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.common.tenancy.EnvKey;
import io.mrta.simulator.common.tenancy.EnvironmentContext;
import io.mrta.simulator.common.text.LegacyFormat;
import io.mrta.simulator.domain.model.Employee;
import io.mrta.simulator.domain.model.GroupPolicyObject;
import io.mrta.simulator.domain.model.OrganizationalUnit;
import io.mrta.simulator.simaudit.SimAuditService;
import io.mrta.simulator.simidentity.SimActor;
import jakarta.persistence.EntityManager;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/** Port of accountPolicyService.ts: whether an AD account can sign in, and the ADUC account options. */
@Service
@Transactional
public class AccountPolicyService {

    public record AccountStatus(boolean canSignIn, List<String> reasons, boolean accountExpired, String passwordExpires,
            boolean passwordExpired, Integer maxPasswordAgeDays, String passwordPolicy) {
    }

    record Policy(String name, int maxAgeDays) {
    }

    private static final JsonMapper JSON = JsonMapper.builder().build();
    private final EntityManager em;
    private final SimAuditService audit;

    public AccountPolicyService(EntityManager em, SimAuditService audit) {
        this.em = em;
        this.audit = audit;
    }

    /** The maxAgeDays of the first GPO linked to the OU or its nearest ancestor that sets one (10 levels). */
    Policy effectivePasswordPolicy(String organizationalUnitId) {
        String ouId = organizationalUnitId;
        for (int depth = 0; ouId != null && depth < 10; depth++) {
            OrganizationalUnit ou = em.find(OrganizationalUnit.class, new EnvKey(EnvironmentContext.require(), ouId));
            if (ou == null) {
                break;
            }
            List<GroupPolicyObject> gpos = em.createQuery("""
                    select g from GPOLink l join GroupPolicyObject g on g.environmentId = l.environmentId and g.id = l.gpoId
                    where l.environmentId = :env and l.ouId = :ou order by l.id""", GroupPolicyObject.class)
                    .setParameter("env", EnvironmentContext.require()).setParameter("ou", ouId).getResultList();
            for (GroupPolicyObject g : gpos) {
                JsonNode s = JSON.readTree(g.getSettingsJson() == null || g.getSettingsJson().isEmpty() ? "{}" : g.getSettingsJson());
                JsonNode max = s.get("maxAgeDays");
                if (max != null && max.isNumber() && max.asDouble() > 0) {
                    return new Policy(g.getName(), max.asInt());
                }
            }
            ouId = ou.getParentId();
        }
        return null;
    }

    @Transactional(readOnly = true)
    public AccountStatus accountStatus(Employee e) {
        return accountStatus(e, Instant.now());
    }

    AccountStatus accountStatus(Employee e, Instant now) {
        Policy policy = e.isAdPasswordNeverExpires() ? null : effectivePasswordPolicy(e.getOrganizationalUnitId());
        Instant passwordExpires = policy == null ? null : e.getAdPasswordLastSet().plus(Duration.ofDays(policy.maxAgeDays()));
        boolean accountExpired = e.getAdAccountExpires() != null && !e.getAdAccountExpires().isAfter(now);
        boolean passwordExpired = passwordExpires != null && !passwordExpires.isAfter(now);
        List<String> reasons = new ArrayList<>();
        if (!e.isAdEnabled()) reasons.add("the account is disabled");
        if (e.isAdLockedOut()) reasons.add("the account is locked out");
        if (accountExpired) reasons.add("the account expired on " + LegacyFormat.localeDate(e.getAdAccountExpires()));
        if (passwordExpired) reasons.add("the password expired on " + LegacyFormat.localeDate(passwordExpires) + " (must be changed)");
        return new AccountStatus(reasons.isEmpty(), reasons, accountExpired,
                passwordExpires == null ? null : io.mrta.simulator.common.json.JsonConfig.JS_ISO.format(passwordExpires), passwordExpired,
                policy == null ? null : policy.maxAgeDays(), policy == null ? null : policy.name());
    }

    private Employee employee(String id) {
        Employee e = em.find(Employee.class, new EnvKey(EnvironmentContext.require(), id));
        if (e == null) {
            throw ApiException.notFound("Employee");
        }
        return e;
    }

    /** ADUC Account tab "Account expires": end of that day, or null for Never. */
    public Employee setAccountExpiration(String employeeId, Instant expires, SimActor actor) {
        Employee e = employee(employeeId).setAdAccountExpires(expires);
        audit.log(actor, "SET_ACCOUNT_EXPIRATION", "Employee", employeeId,
                e.getUsername() + ": account " + (expires != null ? "expires " + LegacyFormat.localeDate(expires) : "never expires"));
        return e;
    }

    public Employee setPasswordNeverExpires(String employeeId, boolean value, SimActor actor) {
        Employee e = employee(employeeId).setAdPasswordNeverExpires(value);
        audit.log(actor, "SET_PASSWORD_NEVER_EXPIRES", "Employee", employeeId, e.getUsername() + ": password never expires = " + value);
        return e;
    }
}
