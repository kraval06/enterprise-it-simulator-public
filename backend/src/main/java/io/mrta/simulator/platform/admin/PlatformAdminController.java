package io.mrta.simulator.platform.admin;

import io.mrta.simulator.platform.account.PlatformRole;
import io.mrta.simulator.platform.auth.CurrentPlatformUser;
import jakarta.validation.Valid;
import jakarta.validation.constraints.NotNull;
import java.util.List;
import java.util.UUID;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

/** Platform administration. SecurityConfig restricts /api/v1/admin/** to PLATFORM_ADMIN; the service checks again. */
@RestController
@RequestMapping("/api/v1/admin")
class PlatformAdminController {

    record StatusChange(@NotNull Boolean disabled) {
    }

    record RoleChange(@NotNull PlatformRole role) {
    }

    private final PlatformAdminService admin;

    PlatformAdminController(PlatformAdminService admin) {
        this.admin = admin;
    }

    @GetMapping("/overview")
    PlatformAdminService.Overview overview() {
        return admin.overview(CurrentPlatformUser.require());
    }

    @GetMapping("/accounts")
    List<PlatformAdminService.AccountRow> accounts() {
        return admin.accounts(CurrentPlatformUser.require());
    }

    @PutMapping("/accounts/{id}/status")
    PlatformAdminService.AccountRow status(@PathVariable UUID id, @Valid @RequestBody StatusChange body) {
        return admin.setDisabled(CurrentPlatformUser.require(), id, body.disabled());
    }

    @PutMapping("/accounts/{id}/role")
    PlatformAdminService.AccountRow role(@PathVariable UUID id, @Valid @RequestBody RoleChange body) {
        return admin.setRole(CurrentPlatformUser.require(), id, body.role());
    }
}
