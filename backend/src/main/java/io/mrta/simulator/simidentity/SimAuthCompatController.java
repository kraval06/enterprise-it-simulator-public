package io.mrta.simulator.simidentity;

import io.mrta.simulator.common.api.ApiException;
import jakarta.servlet.http.HttpServletRequest;
import java.util.Map;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

/**
 * The legacy simulated sign-in API ({@code /api/auth/*}) with its exact response shapes, so the
 * existing login form and Start menu work unchanged. Same service as {@link SimSessionController}.
 */
@RestController
@RequestMapping("/api/v1/environments/{environmentId}/auth")
class SimAuthCompatController {

    record OperatorView(String id, String username, String displayName, String role) {
    }

    record SignInAccount(String username, String displayName, String role) {
    }

    private final SimSessionService sessions;
    private final org.springframework.jdbc.core.simple.JdbcClient jdbc;
    private final boolean showAccountList;

    SimAuthCompatController(SimSessionService sessions, org.springframework.jdbc.core.simple.JdbcClient jdbc,
            @org.springframework.beans.factory.annotation.Value("${mrta.sim.show-account-list:true}") boolean showAccountList) {
        this.sessions = sessions;
        this.jdbc = jdbc;
        this.showAccountList = showAccountList;
    }

    /**
     * operatorService.signInAccounts(): names, usernames and roles of staff logins that can sign in
     * right now; never a password or hash. {"accounts": null} when the list is turned off.
     */
    @GetMapping("/accounts")
    @org.springframework.transaction.annotation.Transactional(readOnly = true)
    public Map<String, Object> accounts(@org.springframework.web.bind.annotation.PathVariable java.util.UUID environmentId) {
        java.util.HashMap<String, Object> out = new java.util.HashMap<>();
        out.put("accounts", !showAccountList ? null : jdbc.sql("""
                SELECT o.username, o.display_name, o.role FROM sim_operator o
                LEFT JOIN employee e ON e.environment_id = o.environment_id AND e.id = o.staff_employee_id
                WHERE o.environment_id = ? AND NOT o.is_system AND o.deleted_at IS NULL AND o.disabled_at IS NULL
                  AND o.role IN ('ADMIN', 'TECHNICIAN')
                  AND (o.staff_employee_id IS NULL OR e.employment_status <> 'TERMINATED')
                ORDER BY o.role, o.display_name
                """).param(environmentId)
                .query((rs, i) -> new SignInAccount(rs.getString(1), rs.getString(2),
                        "ADMIN".equals(rs.getString(3)) ? "Administrator" : "Technician")).list());
        return out;
    }

    @PostMapping("/login")
    Map<String, Object> login(@RequestBody(required = false) Map<String, Object> body, HttpServletRequest req) {
        Object u = body == null ? null : body.get("username");
        Object p = body == null ? null : body.get("password");
        if (!(u instanceof String username) || username.isEmpty() || !(p instanceof String password) || password.isEmpty()) {
            throw ApiException.badRequest("missing_credentials", "Username and password are required");
        }
        SimOperator op = sessions.signIn(HttpSessionAttributes.writing(req), username, password);
        return Map.of("operator", new OperatorView(op.getId(), op.getUsername(), op.getDisplayName(), op.getRole().name()),
                "redirect", op.isStaff() ? "/desktop?start=1" : "/portal");
    }

    @GetMapping("/me")
    Map<String, Object> me(HttpServletRequest req) {
        var actor = sessions.current(HttpSessionAttributes.reading(req));
        java.util.HashMap<String, Object> out = new java.util.HashMap<>();
        out.put("operator", actor.map(a -> new OperatorView(a.id(), a.username(), a.displayName(), a.role().name())).orElse(null));
        return out;
    }

    @PostMapping("/logout")
    Map<String, Object> logout(HttpServletRequest req) {
        sessions.signOut(HttpSessionAttributes.reading(req));
        return Map.of("ok", true);
    }
}
