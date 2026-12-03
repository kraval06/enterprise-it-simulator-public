package io.mrta.simulator.organization;

import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

/** Branding for every page (before any simulated sign-in): platform owner of the environment only. */
@RestController
@RequestMapping("/api/v1/environments/{environmentId}/organization")
class OrganizationController {

    private final OrganizationService organizations;

    OrganizationController(OrganizationService organizations) {
        this.organizations = organizations;
    }

    @GetMapping
    OrganizationService.OrgConfig get() {
        return organizations.load();
    }
}
