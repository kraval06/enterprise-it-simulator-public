package io.mrta.simulator.training;

import io.mrta.simulator.simidentity.SimActor;
import java.util.LinkedHashMap;
import java.util.Map;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;

/** Legacy /api/training/scenarios, /api/training/scenarios/[id]/start and /api/training/attempts/[id]/complete. */
@RestController
@RequestMapping("/api/v1/environments/{environmentId}/training")
class TrainingController {

    private final TrainingService training;

    TrainingController(TrainingService training) {
        this.training = training;
    }

    @GetMapping("/scenarios")
    Map<String, Object> scenarios(SimActor actor) {
        return Map.of("scenarios", training.listScenarios(actor));
    }

    @PostMapping("/scenarios/{id}/start")
    @ResponseStatus(HttpStatus.CREATED)
    Map<String, Object> start(SimActor actor, @PathVariable String id) {
        return Map.of("attempt", training.startAttempt(id, actor));
    }

    @PostMapping("/attempts/{id}/complete")
    Map<String, Object> complete(SimActor actor, @PathVariable String id) {
        TrainingService.Completed c = training.completeAttempt(id, actor);
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("attempt", c.attempt());
        out.put("checks", c.checks());
        return out;
    }
}
