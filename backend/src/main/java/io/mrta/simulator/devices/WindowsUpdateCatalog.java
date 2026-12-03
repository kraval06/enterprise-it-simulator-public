package io.mrta.simulator.devices;

import java.util.ArrayList;
import java.util.List;
import tools.jackson.databind.JsonNode;

/** Port of src/lib/windowsUpdates.ts helpers over catalogs.json#/windowsUpdates. */
public final class WindowsUpdateCatalog {

    private WindowsUpdateCatalog() {
    }

    public static JsonNode all(JsonNode catalogs) {
        return catalogs.path("windowsUpdates").path("catalog");
    }

    public static JsonNode find(JsonNode catalogs, String kb) {
        for (JsonNode u : all(catalogs)) if (u.path("kb").asString().equals(kb)) return u;
        return null;
    }

    /** The newest cumulative update (first by release date, stable). */
    public static JsonNode newestCumulative(JsonNode catalogs) {
        JsonNode best = null;
        for (JsonNode u : all(catalogs)) {
            if (!u.path("cumulative").asBoolean(false)) continue;
            if (best == null || u.path("released").asString().compareTo(best.path("released").asString()) > 0) best = u;
        }
        return best;
    }

    /** The newest cumulative plus every other non-optional, non-cumulative update, in catalog order. */
    public static List<JsonNode> required(JsonNode catalogs) {
        JsonNode newest = newestCumulative(catalogs);
        List<JsonNode> out = new ArrayList<>();
        for (JsonNode u : all(catalogs)) {
            if (u.path("optional").asBoolean(false)) continue;
            if (u.path("cumulative").asBoolean(false) && u != newest) continue;
            out.add(u);
        }
        return out;
    }

    public static List<String> baselineInstalled(JsonNode catalogs) {
        List<String> out = new ArrayList<>();
        catalogs.path("windowsUpdates").path("baselineInstalled").forEach(k -> out.add(k.asString()));
        return out;
    }
}
