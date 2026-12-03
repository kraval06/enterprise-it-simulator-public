package io.mrta.simulator.directory;

import io.mrta.simulator.simidentity.SimActor;
import java.util.Map;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

/** Legacy /api/departments, /ous, /software-catalog, /audit, /sign-in-logs (any staff operator). */
@RestController
@RequestMapping("/api/v1/environments/{environmentId}")
class DirectoryController {

    private final DirectoryService directory;

    DirectoryController(DirectoryService directory) {
        this.directory = directory;
    }

    @GetMapping("/departments")
    Map<String, Object> departments(SimActor actor) {
        return directory.departments();
    }

    @GetMapping("/ous")
    Map<String, Object> ous(SimActor actor) {
        return directory.ous();
    }

    @GetMapping("/software-catalog")
    Map<String, Object> softwareCatalog(SimActor actor) {
        return directory.softwareCatalog();
    }

    /** Visible to any staff operator; destructive actions remain admin-gated elsewhere. */
    @GetMapping("/audit")
    Map<String, Object> audit(SimActor actor) {
        return directory.audit();
    }

    @GetMapping("/sign-in-logs")
    Map<String, Object> signInLogs(SimActor actor, @RequestParam(required = false) String result,
            @RequestParam(required = false) String employeeId, @RequestParam(required = false) String q) {
        return directory.signInLogs(result, employeeId, q);
    }
}
