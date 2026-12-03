package io.mrta.simulator.portal;

import io.mrta.simulator.common.ids.Ids;
import io.mrta.simulator.common.tenancy.Db;
import io.mrta.simulator.domain.model.Employee;
import io.mrta.simulator.domain.model.SignInLog;
import io.mrta.simulator.identity.AccountPolicyService;
import io.mrta.simulator.organization.OrganizationService;
import io.mrta.simulator.simaudit.SimAuditService;
import io.mrta.simulator.simidentity.SimOperator;
import io.mrta.simulator.tickets.SystemOperators;
import java.time.Instant;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;

/**
 * The portal sign-in gate (portalService.authenticatePortalLogin / portalSignInDenial / portalSessionDenial). The
 * employee's real AD/Entra state decides: disabled, locked out, expired, blocked by Conditional Access or sessions
 * revoked all end portal access, as they would for that person's Microsoft 365 sign-in.
 */
@Service
public class PortalSignInService {

    /** Default Domain Password Policy lockoutThreshold. */
    public static final int PORTAL_LOCKOUT_THRESHOLD = 5;

    private final Db db;
    private final AccountPolicyService accounts;
    private final OrganizationService organizations;
    private final SimAuditService audit;

    public PortalSignInService(Db db, AccountPolicyService accounts, OrganizationService organizations, SimAuditService audit) {
        this.db = db;
        this.accounts = accounts;
        this.organizations = organizations;
        this.audit = audit;
    }

    /** Why this employee can't sign in right now (AD + Entra), or null. Call inside a transaction. */
    public String signInDenial(Employee e) {
        if ("TERMINATED".equals(e.getEmploymentStatus())) return "This account is no longer active.";
        var ad = accounts.accountStatus(e);
        if (!ad.canSignIn()) return "Sign-in failed: " + String.join("; ", ad.reasons()) + ". Contact the IT Service Desk.";
        if (!e.isEntraEnabled()) return "Sign-in failed: your Microsoft Entra account is disabled. Contact the IT Service Desk.";
        if (e.isEntraSignInBlocked()) return "Sign-in blocked by a Conditional Access policy. Contact the IT Service Desk.";
        return null;
    }

    /** Whether an existing portal session is still valid for this employee (null = valid). Call inside a transaction. */
    public String sessionDenial(Employee e, Instant signedInAt) {
        if (e.getEntraSessionsRevokedAt() != null && e.getEntraSessionsRevokedAt().isAfter(signedInAt)) return "Your sign-in sessions were revoked by IT. Sign in again.";
        return signInDenial(e);
    }

    private void signInLog(String employeeId, String result, String failureReason) {
        String shortName = organizations.load().shortName();
        db.persist(new SignInLog(Db.env(), Ids.newId()).setEmployeeId(employeeId).setApplication(shortName + " Self-Service Portal").setIpAddress("10.20.0.15")
                .setLocation(shortName + " network").setResult(result).setFailureReason(failureReason).setMfaUsed(false));
    }

    public record Outcome(boolean ok, int status, String error) {
    }

    /**
     * Portal sign-in for an EMPLOYEE login. A wrong password counts against the AD account (lockout at the domain
     * threshold); success records an Entra sign-in and resets the count. Commits on its own: a refused sign-in still
     * counts.
     */
    @Transactional(propagation = Propagation.REQUIRES_NEW)
    public Outcome authenticate(SimOperator operator, boolean passwordOk) {
        Employee employee = operator.getEmployeeId() != null ? db.find(Employee.class, operator.getEmployeeId()) : null;
        if (employee == null) return new Outcome(false, 401, "Invalid credentials");
        var actor = SystemOperators.actor(operator);
        if (!passwordOk) {
            if (!employee.isAdLockedOut()) {
                int count = employee.getAdBadPasswordCount() + 1;
                boolean locked = count >= PORTAL_LOCKOUT_THRESHOLD;
                employee.setAdBadPasswordCount(count).setAdLockedOut(locked).setUpdatedAt(Instant.now());
                audit.log(actor, "PORTAL_SIGNIN_FAILED", "Employee", employee.getId(), "Bad password for " + employee.getUsername() + " (" + count + "/"
                        + PORTAL_LOCKOUT_THRESHOLD + ")" + (locked ? " — account locked out" : ""), false, null);
            }
            signInLog(employee.getId(), "Failure", "Invalid username or password");
            return new Outcome(false, 401, "Invalid credentials");
        }
        String denial = signInDenial(employee);
        if (denial != null) {
            signInLog(employee.getId(), "Failure", denial);
            audit.log(actor, "PORTAL_SIGNIN_FAILED", "Employee", employee.getId(), employee.getUsername() + ": " + denial, false, null);
            return new Outcome(false, 403, denial);
        }
        Instant now = Instant.now();
        employee.setAdBadPasswordCount(0).setAdLastLogon(now).setUpdatedAt(now);
        signInLog(employee.getId(), "Success", null);
        return new Outcome(true, 200, null);
    }

    public record Check(boolean staff, io.mrta.simulator.domain.model.Employee employee, boolean mustChangePassword, String denial) {
    }

    /** The requireEmployee checks for a signed-in login. */
    @Transactional(readOnly = true)
    public Check check(io.mrta.simulator.simidentity.SimActor actor, Instant signedInAt) {
        SimOperator op = db.find(SimOperator.class, actor.id());
        if (op == null || op.getRole() != io.mrta.simulator.simidentity.SimRole.EMPLOYEE || op.getEmployeeId() == null) return new Check(true, null, false, null);
        Employee e = db.find(Employee.class, op.getEmployeeId());
        if (e == null) return new Check(false, null, op.isMustChangePassword(), "This account no longer exists.");
        return new Check(false, e, op.isMustChangePassword(), sessionDenial(e, signedInAt));
    }
}
