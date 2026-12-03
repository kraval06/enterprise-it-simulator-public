package io.mrta.simulator.identity;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.simidentity.SimActor;
import io.mrta.simulator.simidentity.SimSessionService;
import java.time.LocalDate;
import java.time.LocalTime;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ThreadLocalRandom;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PatchMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;

/** Legacy /api/employees/** and /api/licenses. */
@RestController
@RequestMapping("/api/v1/environments/{environmentId}")
class EmployeeController {

    static final List<String> VALID_ACTIONS = List.of("revoke-sessions", "set-account-expiration", "set-password-never-expires", "disable", "enable",
            "unlock", "reset-password", "sync-entra", "require-mfa-reregistration", "mark-mfa-registered", "block-signin", "unblock-signin");

    private final EmployeeService employees;
    private final AccountPolicyService policy;
    private final LicenseService licenses;
    private final MailboxService mailboxes;
    private final SimSessionService sessions;
    private final double syncFailureProbability;
    private final long syncMinMs;
    private final long syncMaxMs;

    EmployeeController(EmployeeService employees, AccountPolicyService policy, LicenseService licenses, MailboxService mailboxes,
            SimSessionService sessions, @Value("${mrta.sim.sync-failure-probability:0.08}") double syncFailureProbability,
            @Value("${mrta.sim.sync-latency-min-ms:500}") long syncMinMs, @Value("${mrta.sim.sync-latency-max-ms:1600}") long syncMaxMs) {
        this.employees = employees;
        this.policy = policy;
        this.licenses = licenses;
        this.mailboxes = mailboxes;
        this.sessions = sessions;
        this.syncFailureProbability = syncFailureProbability;
        this.syncMinMs = syncMinMs;
        this.syncMaxMs = syncMaxMs;
    }

    private static Object v(Map<String, Object> body, String key) {
        return body == null ? null : body.get(key);
    }

    private static String s(Map<String, Object> body, String key) {
        Object x = v(body, key);
        return x == null ? null : x.toString();
    }

    private static boolean truthy(Object x) {
        return x != null && !(x instanceof String str && str.isEmpty()) && !Boolean.FALSE.equals(x);
    }

    @GetMapping("/employees")
    Map<String, Object> search(SimActor actor, @RequestParam(required = false) String q, @RequestParam(required = false) String departmentId,
            @RequestParam(required = false) String organizationalUnitId, @RequestParam(required = false) String status) {
        return Map.of("employees", employees.search(q, departmentId, organizationalUnitId, status));
    }

    @PostMapping("/employees")
    @ResponseStatus(HttpStatus.CREATED)
    Map<String, Object> create(SimActor actor, @RequestBody(required = false) Map<String, Object> b) {
        if (!truthy(v(b, "firstName")) || !truthy(v(b, "lastName")) || !truthy(v(b, "jobTitle")) || !truthy(v(b, "officeLocation"))) {
            throw ApiException.badRequest("validation", "firstName, lastName, jobTitle, and officeLocation are required");
        }
        var e = employees.create(new EmployeeService.NewEmployee(s(b, "firstName"), s(b, "lastName"), s(b, "jobTitle"), s(b, "departmentId"),
                s(b, "managerId"), s(b, "organizationalUnitId"), s(b, "officeLocation"),
                v(b, "phoneExtension") == null ? "0000" : s(b, "phoneExtension")), actor);
        return Map.of("employee", e);
    }

    @GetMapping("/employees/{id}")
    Map<String, Object> get(SimActor actor, @PathVariable String id) {
        return Map.of("employee", employees.detail(id));
    }

    @PatchMapping("/employees/{id}")
    Map<String, Object> update(SimActor actor, @PathVariable String id, @RequestBody Map<String, Object> body) {
        // A request that only moves the employee between OUs gets ADUC's "move to OU" audit trail.
        if (body.size() == 1 && truthy(body.get("organizationalUnitId"))) {
            return Map.of("employee", employees.moveToOU(id, s(body, "organizationalUnitId"), actor));
        }
        Map<String, Object> fields = new LinkedHashMap<>();
        for (String k : EmployeeService.UPDATABLE) {
            if (body.containsKey(k)) {
                fields.put(k, body.get(k));
            }
        }
        return Map.of("employee", employees.update(id, fields, actor));
    }

    @DeleteMapping("/employees/{id}")
    Map<String, Object> delete(SimActor actor, @PathVariable String id) {
        sessions.requireAdmin(actor, "delete employee");
        employees.delete(id, actor);
        return Map.of("ok", true);
    }

    @PostMapping("/employees/{id}/actions")
    Map<String, Object> action(SimActor actor, @PathVariable String id, @RequestBody(required = false) Map<String, Object> body) throws InterruptedException {
        String action = s(body, "action");
        if (action == null || !VALID_ACTIONS.contains(action)) {
            throw ApiException.badRequest("validation", "action must be one of: " + String.join(", ", VALID_ACTIONS));
        }
        Object employee = switch (action) {
            case "disable" -> employees.setAdEnabled(id, false, actor);
            case "enable" -> employees.setAdEnabled(id, true, actor);
            case "unlock" -> employees.unlock(id, actor);
            case "reset-password" -> {
                Object p = v(body, "password");
                if (!(p instanceof String pw) || pw.isEmpty()) {
                    throw ApiException.badRequest("validation", "Enter the new password.");
                }
                yield employees.resetPasswordAsAnswered(id, actor, pw);
            }
            case "sync-entra" -> {
                // Simulated Entra Connect latency/failure at the API boundary (legacy simulatedLatency.ts).
                Thread.sleep(syncMinMs + (long) (ThreadLocalRandom.current().nextDouble() * (syncMaxMs - syncMinMs)));
                if (ThreadLocalRandom.current().nextDouble() < syncFailureProbability) {
                    employees.logFailedSync(id, actor);
                    throw ApiException.status(502, "Entra Connect sync failed: the connector reported a transient error. Try again.");
                }
                yield employees.manualEntraSync(id, actor);
            }
            case "require-mfa-reregistration" -> employees.setMfaRegistered(id, false, actor);
            case "mark-mfa-registered" -> employees.setMfaRegistered(id, true, actor);
            case "block-signin" -> employees.setSignInBlocked(id, true, actor);
            case "unblock-signin" -> employees.setSignInBlocked(id, false, actor);
            case "set-account-expiration" -> {
                if (body.containsKey("expires") && body.get("expires") == null) {
                    yield policy.setAccountExpiration(id, null, actor);
                }
                Object x = v(body, "expires");
                if (!(x instanceof String day) || !day.matches("\\d{4}-\\d{2}-\\d{2}")) {
                    throw ApiException.badRequest("validation", "expires must be a YYYY-MM-DD date or null (never)");
                }
                LocalDate d;
                try {
                    d = LocalDate.parse(day);
                } catch (java.time.format.DateTimeParseException e) {
                    throw ApiException.badRequest("validation", "expires must be a YYYY-MM-DD date or null (never)");
                }
                // new Date(`${day}T23:59:59`): local time of the server (here: the display time zone).
                yield policy.setAccountExpiration(id, d.atTime(LocalTime.of(23, 59, 59)).atZone(io.mrta.simulator.common.text.LegacyFormat.zone()).toInstant(), actor);
            }
            case "revoke-sessions" -> employees.revokeSessions(id, actor);
            case "set-password-never-expires" -> {
                if (!(v(body, "value") instanceof Boolean value)) {
                    throw ApiException.badRequest("validation", "value must be a boolean");
                }
                yield policy.setPasswordNeverExpires(id, value, actor);
            }
            default -> throw new IllegalStateException(action);
        };
        return Map.of("employee", employee);
    }

    @PostMapping("/employees/{id}/licenses")
    Map<String, Object> assignLicense(SimActor actor, @PathVariable String id, @RequestBody(required = false) Map<String, Object> body) {
        if (!(v(body, "licenseId") instanceof String licenseId) || licenseId.isEmpty()) {
            throw ApiException.badRequest("validation", "licenseId is required");
        }
        licenses.assign(id, licenseId, actor);
        return Map.of("ok", true);
    }

    @DeleteMapping("/employees/{id}/licenses")
    Map<String, Object> removeLicense(SimActor actor, @PathVariable String id, @RequestBody(required = false) Map<String, Object> body) {
        if (!(v(body, "licenseId") instanceof String licenseId) || licenseId.isEmpty()) {
            throw ApiException.badRequest("validation", "licenseId is required");
        }
        licenses.remove(id, licenseId, actor);
        return Map.of("ok", true);
    }

    @GetMapping("/employees/{id}/mailbox")
    Map<String, Object> mailbox(SimActor actor, @PathVariable String id) {
        return Map.of("mailbox", mailboxes.get(id));
    }

    /** { action: "enable-archive" | "remove-forwarding" | "add-delegate" | "remove-delegate", username? }. */
    @PostMapping("/employees/{id}/mailbox")
    Map<String, Object> mailboxAction(SimActor actor, @PathVariable String id, @RequestBody(required = false) Map<String, Object> body) {
        String action = s(body, "action");
        if ("enable-archive".equals(action)) mailboxes.enableArchive(id, actor);
        else if ("remove-forwarding".equals(action)) mailboxes.removeForwarding(id, actor);
        else if ("add-delegate".equals(action) || "remove-delegate".equals(action)) {
            mailboxes.setDelegate(id, v(body, "username") == null ? "" : s(body, "username"), "add-delegate".equals(action), actor);
        } else {
            throw ApiException.badRequest("validation", "Unknown action");
        }
        return Map.of("mailbox", mailboxes.get(id));
    }

    @GetMapping("/licenses")
    Map<String, Object> licenses(SimActor actor) {
        return Map.of("licenses", licenses.inventory());
    }
}
