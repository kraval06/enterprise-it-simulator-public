package io.mrta.simulator.snapshots;

import io.mrta.simulator.platform.auth.CurrentPlatformUser;
import java.util.List;
import java.util.UUID;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PatchMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;
import tools.jackson.databind.JsonNode;

/** Platform-side snapshot management for the environment owner. Uses {id}: not gated on a simulated session. */
@RestController
@RequestMapping("/api/v1/environments/{id}")
class SnapshotController {

    record CreateSnapshot(String name, String description) {
    }

    private final SnapshotService snapshots;

    SnapshotController(SnapshotService snapshots) {
        this.snapshots = snapshots;
    }

    @GetMapping("/snapshots")
    List<SnapshotService.Snapshot> list(@PathVariable UUID id) {
        return snapshots.list(id, CurrentPlatformUser.require());
    }

    @GetMapping("/snapshots/usage")
    SnapshotService.Usage usage(@PathVariable UUID id) {
        return snapshots.usage(id, CurrentPlatformUser.require());
    }

    @PostMapping("/snapshots")
    @ResponseStatus(HttpStatus.CREATED)
    SnapshotService.Snapshot create(@PathVariable UUID id, @RequestBody CreateSnapshot body) {
        return snapshots.create(id, CurrentPlatformUser.require(), body.name(), body.description());
    }

    /** Rename / describe. Absent fields are unchanged; "description": null clears it. */
    @PatchMapping("/snapshots/{snapshotId}")
    SnapshotService.Snapshot update(@PathVariable UUID id, @PathVariable UUID snapshotId, @RequestBody JsonNode body) {
        String name = body.hasNonNull("name") ? body.get("name").asString() : null;
        boolean hasDescription = body.has("description");
        String description = body.hasNonNull("description") ? body.get("description").asString() : null;
        return snapshots.update(id, snapshotId, CurrentPlatformUser.require(), name, description, hasDescription);
    }

    @DeleteMapping("/snapshots/{snapshotId}")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    void delete(@PathVariable UUID id, @PathVariable UUID snapshotId) {
        snapshots.delete(id, snapshotId, CurrentPlatformUser.require());
    }

    @PostMapping("/snapshots/{snapshotId}/restore")
    SnapshotService.Snapshot restore(@PathVariable UUID id, @PathVariable UUID snapshotId) {
        return snapshots.restore(id, snapshotId, CurrentPlatformUser.require());
    }

    @PostMapping("/reset")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    void reset(@PathVariable UUID id) {
        snapshots.reset(id, CurrentPlatformUser.require());
    }
}
