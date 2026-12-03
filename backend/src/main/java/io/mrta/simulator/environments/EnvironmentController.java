package io.mrta.simulator.environments;

import io.mrta.simulator.environments.EnvironmentDtos.CreateEnvironment;
import io.mrta.simulator.environments.EnvironmentDtos.EnvironmentView;
import io.mrta.simulator.platform.auth.CurrentPlatformUser;
import jakarta.validation.Valid;
import java.util.List;
import java.util.UUID;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;

/** The signed-in trainee's environments. Path variable {id}: not gated on READY (see WebConfig). */
@RestController
@RequestMapping("/api/v1/environments")
class EnvironmentController {

    private final EnvironmentService environments;
    private final ProvisioningService provisioning;

    EnvironmentController(EnvironmentService environments, ProvisioningService provisioning) {
        this.environments = environments;
        this.provisioning = provisioning;
    }

    @GetMapping
    List<EnvironmentView> mine() {
        return environments.listOwned(CurrentPlatformUser.require()).stream().map(EnvironmentView::of).toList();
    }

    @PostMapping
    @ResponseStatus(HttpStatus.CREATED)
    EnvironmentView create(@Valid @RequestBody CreateEnvironment body) {
        return EnvironmentView.of(provisioning.createFor(CurrentPlatformUser.require(), body.name()));
    }

    @GetMapping("/{id}")
    EnvironmentView get(@PathVariable UUID id) {
        return EnvironmentView.of(environments.requireOwned(id, CurrentPlatformUser.require()));
    }

    /** Makes {id} the environment the simulator UI (/api/v1/sim/**) works in for this browser session. */
    @PostMapping("/{id}/activate")
    EnvironmentView activate(@PathVariable UUID id, jakarta.servlet.http.HttpServletRequest req) {
        TrainingEnvironment env = environments.requireUsable(id, CurrentPlatformUser.require());
        req.getSession().setAttribute(ActiveEnvironment.SESSION_KEY, env.getId());
        return EnvironmentView.of(env);
    }

    /** Resumes a failed or interrupted provisioning. */
    @PostMapping("/{id}/provision")
    EnvironmentView retryProvisioning(@PathVariable UUID id) {
        environments.requireOwned(id, CurrentPlatformUser.require());
        return EnvironmentView.of(provisioning.provision(id));
    }
}
