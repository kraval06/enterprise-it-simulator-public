package io.mrta.simulator.simidentity;

import io.mrta.simulator.platform.auth.CurrentPlatformUser;
import jakarta.validation.Valid;
import jakarta.validation.constraints.NotNull;
import java.util.UUID;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

/** Platform-side management of the simulated administrator. Uses {id}: platform-authorized, not a simulated session. */
@RestController
@RequestMapping("/api/v1/environments/{id}/sim-admin")
class SimAdminSetupController {

    record SetPassword(@NotNull String password) {
    }

    private final SimAdminSetupService service;

    SimAdminSetupController(SimAdminSetupService service) {
        this.service = service;
    }

    @GetMapping
    SimAdminSetupService.Status status(@PathVariable UUID id) {
        return service.status(id, CurrentPlatformUser.require());
    }

    @PutMapping("/password")
    SimAdminSetupService.Status setPassword(@PathVariable UUID id, @Valid @RequestBody SetPassword body) {
        return service.setPassword(id, CurrentPlatformUser.require(), body.password());
    }
}
