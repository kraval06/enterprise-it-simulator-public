package io.mrta.simulator.scenarios;

import java.util.LinkedHashMap;
import java.util.Map;

/**
 * A scenario's ticket plus the affected resource ids, stored on the ticket as scenarioDataJson (insertion order kept, as
 * JSON.stringify does).
 */
public record BuiltScenario(LinkedHashMap<String, String> data, ScenarioTicket ticket) {

    public static LinkedHashMap<String, String> data(String... kv) {
        LinkedHashMap<String, String> m = new LinkedHashMap<>();
        for (int i = 0; i < kv.length; i += 2) m.put(kv[i], kv[i + 1]);
        return m;
    }

    public static LinkedHashMap<String, String> data(Map<String, String> base, String... kv) {
        LinkedHashMap<String, String> m = new LinkedHashMap<>(base);
        for (int i = 0; i < kv.length; i += 2) m.put(kv[i], kv[i + 1]);
        return m;
    }
}
