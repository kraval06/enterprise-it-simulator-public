package io.mrta.simulator.printers;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.simidentity.SimActor;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;
import tools.jackson.databind.JsonNode;

/** Legacy /api/printers and /api/printers/[id]/actions. */
@RestController
@RequestMapping("/api/v1/environments/{environmentId}/printers")
class PrinterController {

    static final List<String> VALID_ACTIONS = List.of("clear-queue", "restart-spooler", "set-online", "set-offline", "reinstall-driver", "replace-toner", "replace-fuser");

    private final PrinterService printers;

    PrinterController(PrinterService printers) {
        this.printers = printers;
    }

    @GetMapping
    Map<String, Object> list(SimActor actor) {
        return Map.of("printers", printers.list());
    }

    @PostMapping("/{id}/actions")
    Map<String, Object> action(SimActor actor, @PathVariable String id, @RequestBody(required = false) JsonNode body) {
        JsonNode a = body == null ? null : body.get("action");
        String action = a != null && a.isString() ? a.asString() : null;
        if (action == null || !VALID_ACTIONS.contains(action)) throw ApiException.status(400, "action must be one of: " + String.join(", ", VALID_ACTIONS));
        Map<String, Object> out = new LinkedHashMap<>();
        if (action.equals("replace-toner") || action.equals("replace-fuser")) {
            out.put("message", printers.replacePrinterSupply(id, action.equals("replace-toner") ? "toner" : "fuser", actor));
            out.put("printer", printers.printer(id));
            return out;
        }
        out.put("printer", switch (action) {
            case "clear-queue" -> printers.clearPrintQueue(id, actor);
            case "restart-spooler" -> printers.restartPrintSpooler(id, actor);
            case "set-online" -> printers.setPrinterStatus(id, "Online", actor);
            case "set-offline" -> printers.setPrinterStatus(id, "Offline", actor);
            default -> printers.reinstallPrinterDriver(id, actor);
        });
        return out;
    }
}
