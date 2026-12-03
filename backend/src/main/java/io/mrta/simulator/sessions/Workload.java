package io.mrta.simulator.sessions;

import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.function.DoubleSupplier;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ObjectNode;

/** Port of src/lib/workload.ts: difficulty settings and the adaptive arrival rule (pure, no database). */
public final class Workload {

    private Workload() {
    }

    public static final List<String> DIFFICULTIES = List.of("EASY", "MEDIUM", "HARD");
    public static final List<String> TIERS = List.of("BASIC", "INTERMEDIATE", "ADVANCED");
    /** Statuses that count toward the actionable backlog. */
    public static final List<String> ACTIONABLE_STATUSES = List.of("NEW", "ASSIGNED", "REOPENED", "IN_PROGRESS");

    public static final int MIN_INTERVAL_SEC = 5;
    public static final int MAX_INTERVAL_SEC = 3600;
    public static final int MAX_INITIAL = 25;
    public static final int MAX_ACTIONABLE = 60;
    public static final int MIN_REPLY_SEC = 1;
    public static final int MAX_REPLY_SEC = 600;

    private static final JsonMapper JSON = JsonMapper.builder().build();

    /** One difficulty's settings; pairs are [min, max]. Numbers are doubles because admins may store any JSON number. */
    public record Settings(double initialTickets, double[] normalIntervalSec, double[] emptyQueueIntervalSec, double[] targetBacklog, double maxActionable,
            Map<String, Double> tierWeights, double[] replyDelaySec) {

        public ObjectNode toJson() {
            ObjectNode o = JSON.createObjectNode();
            o.set("initialTickets", n(initialTickets));
            o.set("normalIntervalSec", pair(normalIntervalSec));
            o.set("emptyQueueIntervalSec", pair(emptyQueueIntervalSec));
            o.set("targetBacklog", pair(targetBacklog));
            o.set("maxActionable", n(maxActionable));
            ObjectNode w = o.putObject("tierWeights");
            tierWeights.forEach((k, v) -> w.set(k, n(v)));
            o.set("replyDelaySec", pair(replyDelaySec));
            return o;
        }
    }

    /** A JS number as JSON: integral values without ".0". */
    static JsonNode n(double v) {
        if (!Double.isFinite(v)) return JSON.getNodeFactory().nullNode(); // JSON.stringify(NaN) === "null"
        return v == Math.rint(v) && Math.abs(v) < 1e15 ? JSON.getNodeFactory().numberNode((long) v) : JSON.getNodeFactory().numberNode(v);
    }

    private static JsonNode pair(double[] p) {
        var a = JSON.createArrayNode();
        a.add(n(p[0]));
        a.add(n(p[1]));
        return a;
    }

    private static Map<String, Double> weights(double basic, double intermediate, double advanced) {
        Map<String, Double> m = new LinkedHashMap<>();
        m.put("BASIC", basic);
        m.put("INTERMEDIATE", intermediate);
        m.put("ADVANCED", advanced);
        return m;
    }

    public static Map<String, Settings> defaults() {
        Map<String, Settings> d = new LinkedHashMap<>();
        d.put("EASY", new Settings(5, new double[] {300, 480}, new double[] {60, 120}, new double[] {3, 6}, 10, weights(80, 20, 0), new double[] {3, 10}));
        d.put("MEDIUM", new Settings(8, new double[] {120, 240}, new double[] {20, 45}, new double[] {6, 12}, 18, weights(50, 38, 12), new double[] {5, 20}));
        d.put("HARD", new Settings(12, new double[] {30, 90}, new double[] {5, 15}, new double[] {12, 25}, 32, weights(40, 32, 28), new double[] {10, 45}));
        return d;
    }

    private static double uniform(double[] p, DoubleSupplier rand) {
        return p[0] + rand.getAsDouble() * Math.max(0, p[1] - p[0]);
    }

    /** Seconds until the next arrival for this backlog, or null at the cap. */
    public static Double arrivalDelaySeconds(Settings s, long actionable, DoubleSupplier rand) {
        double targetMin = s.targetBacklog()[0];
        double targetMax = s.targetBacklog()[1];
        if (actionable >= s.maxActionable()) return null;
        if (actionable <= 0) return uniform(s.emptyQueueIntervalSec(), rand);
        double normal = uniform(s.normalIntervalSec(), rand);
        if (actionable < targetMin) return normal * (0.5 + 0.5 * (actionable / targetMin));
        if (actionable <= targetMax) return normal;
        double span = Math.max(1, s.maxActionable() - targetMax);
        return normal * (1 + 1.5 * Math.min(1, (actionable - targetMax) / span));
    }

    /** JS Number(x) for a stored value; null for undefined/NaN. Number(null) is 0, as is Number([]); Number([x]) is Number(x). */
    private static Double num(JsonNode v) {
        if (v == null || v.isMissingNode()) return null;
        if (v.isNull()) return 0d;
        if (v.isArray()) return v.isEmpty() ? 0d : v.size() == 1 && !v.get(0).isArray() ? num(v.get(0).isNull() ? JSON.getNodeFactory().stringNode("") : v.get(0)) : null;
        if (v.isNumber()) return v.asDouble();
        if (v.isBoolean()) return v.asBoolean() ? 1d : 0d;
        if (v.isString()) {
            String t = v.asString().trim();
            if (t.isEmpty()) return 0d;
            try {
                double d = Double.parseDouble(t);
                return Double.isFinite(d) ? d : null;
            } catch (NumberFormatException e) {
                return null;
            }
        }
        return null;
    }

    private static double[] pair(JsonNode v, double[] fallback) {
        if (v == null || !v.isArray() || v.size() != 2) return fallback;
        Double a = num(v.get(0));
        Double b = num(v.get(1));
        return a != null && b != null ? new double[] {a, b} : fallback;
    }

    /** Merges stored overrides onto the defaults (unknown/malformed values fall back). */
    public static Map<String, Settings> resolve(String json) {
        JsonNode stored;
        try {
            stored = json == null || json.isEmpty() ? JSON.createObjectNode() : JSON.readTree(json);
        } catch (RuntimeException e) {
            stored = JSON.createObjectNode();
        }
        if (stored == null || !stored.isObject()) stored = JSON.createObjectNode();
        Map<String, Settings> out = new LinkedHashMap<>();
        for (var e : defaults().entrySet()) {
            Settings base = e.getValue();
            JsonNode o = stored.path(e.getKey());
            Double initial = num(o.get("initialTickets"));
            Double max = num(o.get("maxActionable"));
            Map<String, Double> w = new LinkedHashMap<>(base.tierWeights());
            if (o.path("tierWeights").isObject()) {
                for (var x : o.path("tierWeights").properties()) {
                    Double d = num(x.getValue());
                    w.put(x.getKey(), d == null ? Double.NaN : d);
                }
            }
            out.put(e.getKey(), new Settings(initial != null ? initial : base.initialTickets(), pair(o.get("normalIntervalSec"), base.normalIntervalSec()),
                    pair(o.get("emptyQueueIntervalSec"), base.emptyQueueIntervalSec()), pair(o.get("targetBacklog"), base.targetBacklog()),
                    max != null ? max : base.maxActionable(), w, pair(o.get("replyDelaySec"), base.replyDelaySec())));
        }
        return out;
    }

    public static ObjectNode toJson(Map<String, Settings> config) {
        ObjectNode o = JSON.createObjectNode();
        config.forEach((k, v) -> o.set(k, v.toJson()));
        return o;
    }

    /** An error message, or null when the settings are usable. */
    public static String validate(Settings s) {
        String[][] names = {{"Normal interval"}, {"Empty-queue interval"}};
        double[][] pairs = {s.normalIntervalSec(), s.emptyQueueIntervalSec()};
        for (int i = 0; i < 2; i++) {
            double a = pairs[i][0];
            double b = pairs[i][1];
            if (a < MIN_INTERVAL_SEC || b > MAX_INTERVAL_SEC || a > b) {
                return names[i][0] + " must be between " + MIN_INTERVAL_SEC + "s and " + MAX_INTERVAL_SEC + "s, with min ≤ max.";
            }
        }
        double ra = s.replyDelaySec()[0];
        double rb = s.replyDelaySec()[1];
        if (ra < MIN_REPLY_SEC || rb > MAX_REPLY_SEC || ra > rb) {
            return "Employee reply delay must be between " + MIN_REPLY_SEC + "s and " + MAX_REPLY_SEC + "s, with min ≤ max.";
        }
        if (s.initialTickets() < 0 || s.initialTickets() > MAX_INITIAL) return "Initial tickets must be between 0 and " + MAX_INITIAL + ".";
        if (s.targetBacklog()[0] < 0 || s.targetBacklog()[0] > s.targetBacklog()[1]) return "Target backlog min must be ≤ max.";
        if (s.maxActionable() < 1 || s.maxActionable() > MAX_ACTIONABLE) return "Backlog cap must be between 1 and " + MAX_ACTIONABLE + ".";
        if (s.maxActionable() <= s.targetBacklog()[1]) return "Backlog cap must be above the target backlog maximum.";
        var w = s.tierWeights().values();
        if (w.stream().anyMatch(x -> x < 0) || w.stream().allMatch(x -> x == 0)) return "Tier weights must be non-negative and not all zero.";
        return null;
    }

    /** Parses a request body's settings object the way the legacy route passed it straight through (JS coercion on comparison). */
    public static Settings fromRequest(JsonNode o) {
        if (o == null || !o.isObject()) throw new IllegalArgumentException("settings must be an object");
        Map<String, Double> w = new LinkedHashMap<>();
        if (o.path("tierWeights").isObject()) for (var x : o.path("tierWeights").properties()) w.put(x.getKey(), orNaN(num(x.getValue())));
        return new Settings(orNaN(num(o.get("initialTickets"))), rawPair(o.get("normalIntervalSec")), rawPair(o.get("emptyQueueIntervalSec")),
                rawPair(o.get("targetBacklog")), orNaN(num(o.get("maxActionable"))), w, rawPair(o.get("replyDelaySec")));
    }

    private static double orNaN(Double d) {
        return d == null ? Double.NaN : d;
    }

    private static double[] rawPair(JsonNode v) {
        if (v == null || !v.isArray() || v.size() < 2) throw new IllegalArgumentException("settings pairs must be [min, max]");
        return new double[] {orNaN(num(v.get(0))), orNaN(num(v.get(1)))};
    }
}
