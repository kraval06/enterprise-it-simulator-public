package io.mrta.simulator.terminal;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.simidentity.SimActor;
import java.util.Map;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;
import tools.jackson.databind.JsonNode;

/** Legacy POST /api/terminal/run. A command that fails outright is a 400 { error } (the legacy route's catch). */
@RestController
@RequestMapping("/api/v1/environments/{environmentId}/terminal")
class TerminalController {

    private final CommandService commands;

    TerminalController(CommandService commands) {
        this.commands = commands;
    }

    @PostMapping("/run")
    Map<String, Object> run(SimActor actor, @RequestBody(required = false) JsonNode body) {
        JsonNode input = body == null ? null : body.get("input");
        if (input == null || !input.isString()) throw ApiException.status(400, "input is required");
        JsonNode host = body.get("currentHostname");
        String currentHostname = host != null && host.isString() ? host.asString() : null;
        try {
            return commands.run(input.asString(), actor, currentHostname).body();
        } catch (ApiException e) {
            throw e.status().value() == 400 ? e : ApiException.status(400, e.getMessage());
        } catch (RuntimeException e) {
            throw ApiException.status(400, e.getMessage() != null ? e.getMessage() : "Command failed");
        }
    }
}
