package io.mrta.simulator.scenarios;

import io.mrta.simulator.common.org.Catalogs;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Component;
import tools.jackson.databind.JsonNode;

/**
 * The scenario registry (definitions.ts SCENARIOS + INTERNAL_SCENARIOS): metadata from catalogs.json in legacy order (the
 * order matters, it feeds the seeded candidate ordering), {@code create} from the ScenarioSource beans.
 */
@Component
public class ScenarioRegistry {

    private static final Logger log = LoggerFactory.getLogger(ScenarioRegistry.class);

    private final Catalogs catalogs;
    private final Map<String, ScenarioDef.Creator> creators = new HashMap<>();
    private volatile List<ScenarioDef> all;

    public ScenarioRegistry(Catalogs catalogs, List<ScenarioSource> sources) {
        this.catalogs = catalogs;
        for (ScenarioSource s : sources) {
            s.creators().forEach((id, c) -> {
                if (creators.put(id, c) != null) throw new IllegalStateException("Scenario " + id + " is implemented twice");
            });
        }
    }

    private List<ScenarioDef> load() {
        List<ScenarioDef> out = new ArrayList<>();
        List<String> missing = new ArrayList<>();
        for (JsonNode s : catalogs.current().path("scenarios")) {
            String id = s.path("id").asString();
            ScenarioDef.Creator c = creators.get(id);
            if (c == null) {
                missing.add(id);
                continue;
            }
            out.add(new ScenarioDef(id, s.path("title").asString(), s.path("category").asString(), s.path("tier").asString(), s.path("weight").asDouble(),
                    s.path("internal").asBoolean(), c));
        }
        if (!missing.isEmpty()) log.info("{} scenario(s) not ported yet and never generated: {}", missing.size(), missing);
        return List.copyOf(out);
    }

    public List<ScenarioDef> all() {
        if (all == null) all = load();
        return all;
    }

    /** The scenarios generated at random (not the incident/mistake-only ones). */
    public List<ScenarioDef> generated() {
        return all().stream().filter(s -> !s.internal()).toList();
    }

    /** The scenario's employee-facing symptom family (cant_print, no_network, …), or null. */
    public String symptomOf(String id) {
        for (JsonNode s : catalogs.current().path("scenarios"))
            if (s.path("id").asString().equals(id)) return s.path("symptom").isString() ? s.path("symptom").asString() : null;
        return null;
    }

    public Optional<ScenarioDef> get(String id) {
        return all().stream().filter(s -> s.id().equals(id)).findFirst();
    }
}
