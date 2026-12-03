package io.mrta.simulator.platform.guest;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.environments.ActiveEnvironment;
import io.mrta.simulator.platform.auth.CurrentPlatformUser;
import io.mrta.simulator.platform.auth.PlatformPrincipal;
import io.mrta.simulator.platform.auth.PlatformSignIn;
import io.mrta.simulator.simidentity.HttpSessions;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.time.Instant;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;

/** Try Guest Demo: a challenge, then the demo (signed in on the spot); a guest can end its demo early. */
@RestController
@RequestMapping("/api/v1/guest")
class GuestController {

    record StartRequest(String challenge, String solution) {
    }

    record StartResponse(String environmentId, Instant expiresAt, String redirect) {
    }

    private final GuestService guests;
    private final PlatformSignIn signIn;

    GuestController(GuestService guests, PlatformSignIn signIn) {
        this.guests = guests;
        this.signIn = signIn;
    }

    /** Public: whether the demo is offered on this server, and for how long a demo lasts. */
    @GetMapping("/info")
    java.util.Map<String, Object> info() {
        return java.util.Map.of("enabled", guests.enabled(), "hours", guests.ttl().toHours());
    }

    @PostMapping("/challenge")
    GuestChallenges.Challenge challenge() {
        return guests.challenge();
    }

    @PostMapping("/start")
    StartResponse start(@RequestBody StartRequest body, HttpServletRequest req, HttpServletResponse res) {
        if (body == null) throw ApiException.badRequest("invalid_challenge", "The verification step expired. Please try again.");
        // Any earlier sign-in in this browser ends: the demo gets a fresh session of its own.
        var old = req.getSession(false);
        if (old != null) old.invalidate();
        var started = guests.start(body.challenge(), body.solution(), req.getRemoteAddr(), () -> HttpSessions.writing(req));
        signIn.signIn(started.principal(), req, res);
        req.getSession().setAttribute(ActiveEnvironment.SESSION_KEY, started.environmentId());
        return new StartResponse(started.environmentId().toString(), started.expiresAt(), "/desktop");
    }

    /**
     * Back into the simulator as the demo's administrator (after signing out of the simulated organization, or if the
     * guest locked itself out there). No password involved; only the guest's own environment.
     */
    @PostMapping("/resume-simulator")
    StartResponse resumeSimulator(HttpServletRequest req) {
        PlatformPrincipal p = CurrentPlatformUser.require();
        var env = guests.resumeSimulator(p, HttpSessions.writing(req));
        req.getSession().setAttribute(ActiveEnvironment.SESSION_KEY, env);
        return new StartResponse(env.toString(), null, "/desktop");
    }

    /** Ends the signed-in guest's demo now: deletes the guest, its environment and its sessions. */
    @PostMapping("/end")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    void end(HttpServletRequest req) {
        PlatformPrincipal p = CurrentPlatformUser.require();
        if (!p.isGuest()) throw new ApiException(HttpStatus.FORBIDDEN, "not_a_guest", "Only a guest demo can be ended here");
        guests.endNow(p.accountId());
        var session = req.getSession(false);
        if (session != null) session.invalidate();
    }
}
