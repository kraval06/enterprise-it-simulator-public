package io.mrta.simulator.sessions;

import io.mrta.simulator.platform.auth.CurrentPlatformUser;
import io.mrta.simulator.simidentity.SimActor;
import io.mrta.simulator.simidentity.SimSessionService;
import io.mrta.simulator.snapshots.SnapshotService;
import java.util.LinkedHashMap;
import java.util.Map;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

/** Legacy /api/admin/requester-policy and /api/admin/reset-organization (Admin Control Panel). */
@RestController
@RequestMapping("/api/v1/environments/{environmentId}/admin")
class AdminOrganizationController {

    /** requesterPolicy.ts REQUESTER_RULE: the rule is fixed (see RequesterPolicy); this only describes it. */
    static final String REQUESTER_RULE = "Any active employee can be a requester, IT staff and administrators included. "
            + "The technician working the session, and anyone signed in to the staff console, never is.";

    private final SimSessionService sessions;
    private final SnapshotService snapshots;

    AdminOrganizationController(SimSessionService sessions, SnapshotService snapshots) {
        this.sessions = sessions;
        this.snapshots = snapshots;
    }

    @GetMapping("/requester-policy")
    Map<String, Object> requesterPolicy(SimActor actor) {
        sessions.requireAdmin(actor, "requester policy");
        return Map.of("rule", REQUESTER_RULE);
    }

    /**
     * "Reset the entire fictional organization" (spec section 16). Legacy re-ran prisma/seed.ts on the one database;
     * here it is the environment's own reset to the baseline template, which first keeps a safety snapshot (so the
     * reset can be undone) and only touches this environment. It needs both the simulated administrator and the
     * platform account that may manage the environment: a simulated admin login never grants platform rights. The
     * environment's epoch moves on, so every simulated sign-in ends, as legacy's wiped Session table did.
     */
    @PostMapping("/reset-organization")
    Map<String, Object> resetOrganization(SimActor actor) {
        sessions.requireAdmin(actor, "reset organization");
        snapshots.reset(actor.environmentId(), CurrentPlatformUser.require());
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("ok", true);
        out.put("message", "Organization reset to factory defaults. You will need to sign in again.");
        return out;
    }
}
