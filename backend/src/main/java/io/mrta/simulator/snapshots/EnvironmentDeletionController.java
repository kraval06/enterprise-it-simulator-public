package io.mrta.simulator.snapshots;

import io.mrta.simulator.environments.ActiveEnvironment;
import io.mrta.simulator.environments.EnvironmentDtos.DeleteEnvironment;
import io.mrta.simulator.platform.auth.CurrentPlatformUser;
import jakarta.servlet.http.HttpServletRequest;
import java.util.UUID;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;

/**
 * DELETE /api/v1/environments/{id} with {"confirmName": "<the environment's name>"}: permanently deletes one of the
 * caller's environments (see SnapshotService.deleteEnvironment). Lives beside the snapshot store, which it also clears.
 */
@RestController
class EnvironmentDeletionController {

    private final SnapshotService snapshots;

    EnvironmentDeletionController(SnapshotService snapshots) {
        this.snapshots = snapshots;
    }

    @DeleteMapping("/api/v1/environments/{id}")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    void delete(@PathVariable UUID id, @RequestBody(required = false) DeleteEnvironment body, HttpServletRequest req) {
        snapshots.deleteEnvironment(id, CurrentPlatformUser.require(), body == null ? null : body.confirmName());
        var session = req.getSession(false);
        if (session != null && id.equals(session.getAttribute(ActiveEnvironment.SESSION_KEY))) session.removeAttribute(ActiveEnvironment.SESSION_KEY);
    }
}
