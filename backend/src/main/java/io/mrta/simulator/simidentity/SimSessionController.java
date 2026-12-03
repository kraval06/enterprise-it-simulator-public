package io.mrta.simulator.simidentity;

import jakarta.servlet.http.HttpServletRequest;
import jakarta.validation.Valid;
import jakarta.validation.constraints.NotBlank;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;

/** The simulated Windows sign-in for one environment (legacy /api/auth/login, /logout, /me). */
@RestController
@RequestMapping("/api/v1/environments/{environmentId}/sim-session")
class SimSessionController {

    record SimLogin(@NotBlank String username, @NotBlank String password) {
    }

    record OperatorView(String id, String username, String displayName, String role) {
        static OperatorView of(SimActor a) {
            return new OperatorView(a.id(), a.username(), a.displayName(), a.role().name());
        }
    }

    record CurrentOperator(OperatorView operator) {
    }

    private final SimSessionService sessions;

    SimSessionController(SimSessionService sessions) {
        this.sessions = sessions;
    }

    @GetMapping
    CurrentOperator current(HttpServletRequest req) {
        return new CurrentOperator(sessions.current(HttpSessionAttributes.reading(req)).map(OperatorView::of).orElse(null));
    }

    @PostMapping
    CurrentOperator signIn(@Valid @RequestBody SimLogin body, HttpServletRequest req) {
        SimOperator op = sessions.signIn(HttpSessionAttributes.writing(req), body.username(), body.password());
        return new CurrentOperator(new OperatorView(op.getId(), op.getUsername(), op.getDisplayName(), op.getRole().name()));
    }

    @DeleteMapping
    @ResponseStatus(HttpStatus.NO_CONTENT)
    void signOut(HttpServletRequest req) {
        sessions.signOut(HttpSessionAttributes.reading(req));
    }
}
