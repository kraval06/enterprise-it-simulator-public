package io.mrta.simulator.onboarding;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.simidentity.SimActor;
import java.util.LinkedHashMap;
import java.util.Map;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;
import tools.jackson.databind.JsonNode;

/** Legacy /api/onboarding and /api/onboarding/computers. */
@RestController
@RequestMapping("/api/v1/environments/{environmentId}/onboarding")
class OnboardingController {

    private final OnboardingService onboarding;

    OnboardingController(OnboardingService onboarding) {
        this.onboarding = onboarding;
    }

    private static String str(JsonNode body, String field) {
        JsonNode v = body == null ? null : body.get(field);
        return v != null && v.isString() ? v.asString() : null;
    }

    /** JavaScript truthiness for an optional string field (`b.x || fallback`). */
    private static String truthy(JsonNode body, String field) {
        String s = str(body, field);
        return s == null || s.isEmpty() ? null : s;
    }

    private static String kindOf(JsonNode body) {
        String k = str(body, "kind");
        return "LAPTOP".equals(k) || "DESKTOP".equals(k) ? k : null;
    }

    @GetMapping
    Map<String, Object> options(SimActor actor) {
        return onboarding.onboardingOptions();
    }

    /** Runs the guided flow; 200 with each step's outcome even when a step fails. */
    @PostMapping
    Map<String, Object> onboard(SimActor actor, @RequestBody(required = false) JsonNode b) {
        String computerAssetId = truthy(b, "computerAssetId") != null ? str(b, "computerAssetId") : str(b, "laptopAssetId");
        Map<String, String> required = new LinkedHashMap<>();
        required.put("firstName", str(b, "firstName"));
        required.put("lastName", str(b, "lastName"));
        required.put("jobTitle", str(b, "jobTitle"));
        required.put("departmentId", str(b, "departmentId"));
        required.put("licenseId", str(b, "licenseId"));
        required.put("computerAssetId", computerAssetId);
        required.put("hostname", str(b, "hostname"));
        for (var e : required.entrySet()) {
            if (e.getValue() == null || e.getValue().strip().isEmpty()) throw ApiException.status(400, e.getKey() + " is required");
        }
        String office = truthy(b, "officeLocation");
        String phone = truthy(b, "phoneExtension");
        var input = new OnboardingService.Input(str(b, "firstName"), str(b, "lastName"), str(b, "jobTitle"), str(b, "departmentId"), truthy(b, "managerId"),
                office != null ? office : onboarding.defaultOfficeLocation(), phone != null ? phone : "", str(b, "licenseId"), computerAssetId, str(b, "reservationToken"),
                str(b, "hostname"));
        try {
            return onboarding.onboardEmployee(input, actor);
        } catch (ApiException e) {
            throw e.status().value() == 400 ? e : ApiException.status(400, e.getMessage());
        }
    }

    @GetMapping("/computers")
    Map<String, Object> available(SimActor actor) {
        return onboarding.availability();
    }

    @PostMapping("/computers")
    Map<String, Object> computers(SimActor actor, @RequestBody(required = false) JsonNode b) {
        String action = str(b, "action");
        if ("auto-assign".equals(action)) {
            String kind = kindOf(b);
            if (kind == null) throw ApiException.status(400, "kind must be LAPTOP or DESKTOP");
            return onboarding.autoAssign(kind, str(b, "releaseToken"), actor);
        }
        if ("reserve".equals(action)) {
            String assetId = str(b, "assetId");
            if (assetId == null) throw ApiException.status(400, "assetId is required");
            return onboarding.reserve(assetId, str(b, "releaseToken"), actor);
        }
        if ("autofill-name".equals(action)) {
            String kind = kindOf(b);
            if (kind == null) throw ApiException.status(400, "kind must be LAPTOP or DESKTOP");
            return onboarding.autofillName(kind, str(b, "token"), actor);
        }
        if ("release".equals(action)) {
            String token = str(b, "token");
            if (token == null) throw ApiException.status(400, "token is required");
            return onboarding.release(token, actor);
        }
        throw ApiException.status(400, "Unknown action");
    }
}
