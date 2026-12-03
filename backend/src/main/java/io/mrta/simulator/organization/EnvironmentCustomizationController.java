package io.mrta.simulator.organization;

import io.mrta.simulator.organization.OrganizationService.OrgIdentity;
import io.mrta.simulator.platform.auth.CurrentPlatformUser;
import java.util.UUID;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

/** Platform-side: the owner customizes an environment's organization. Uses {id}: not gated on a simulated session. */
@RestController
@RequestMapping("/api/v1/environments/{id}/customization")
class EnvironmentCustomizationController {

    private final EnvironmentCustomizationService customization;

    EnvironmentCustomizationController(EnvironmentCustomizationService customization) {
        this.customization = customization;
    }

    @PostMapping("/preview")
    OrganizationMigrationService.Plan preview(@PathVariable UUID id, @RequestBody OrgIdentity body) {
        return customization.preview(id, CurrentPlatformUser.require(), body);
    }

    @PostMapping("/apply")
    OrganizationMigrationService.ApplyResult apply(@PathVariable UUID id, @RequestBody OrgIdentity body) {
        return customization.apply(id, CurrentPlatformUser.require(), body);
    }
}
