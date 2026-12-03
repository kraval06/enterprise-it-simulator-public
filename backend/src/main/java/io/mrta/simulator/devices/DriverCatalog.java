package io.mrta.simulator.devices;

import tools.jackson.databind.JsonNode;

/** Port of the lookups in src/lib/driverCatalog.ts over catalogs.json#/drivers. */
public final class DriverCatalog {

    private DriverCatalog() {
    }

    public static JsonNode device(JsonNode catalogs, String instanceId) {
        for (JsonNode d : catalogs.path("drivers").path("catalog")) {
            if (d.path("instanceId").asString().equals(instanceId)) {
                return d;
            }
        }
        return null;
    }

    public static JsonNode version(JsonNode catalogs, String instanceId, String version) {
        JsonNode d = device(catalogs, instanceId);
        if (d == null) {
            return null;
        }
        for (JsonNode v : d.path("versions")) {
            if (v.path("version").asString().equals(version)) {
                return v;
            }
        }
        return null;
    }

    public record DriverPackage(String id, String deviceName, String provider, String version, String date, boolean compatible, String known,
            boolean requiresRestart) {
    }

    /** "Browse my computer for drivers": the driver store, including packages for other hardware of the same class. */
    public static java.util.List<DriverPackage> packagesFor(JsonNode catalogs, String instanceId, String deviceClass) {
        java.util.List<DriverPackage> out = new java.util.ArrayList<>();
        for (JsonNode d : catalogs.path("drivers").path("catalog")) {
            if (!d.path("deviceClass").asString().equals(deviceClass)) continue;
            for (JsonNode v : d.path("versions")) {
                out.add(new DriverPackage(d.path("instanceId").asString() + "|" + v.path("version").asString(), d.path("friendlyName").asString(),
                        d.path("provider").asString(), v.path("version").asString(), v.path("date").asString(), d.path("instanceId").asString().equals(instanceId),
                        v.hasNonNull("note") ? v.path("note").asString() : null, v.path("requiresRestart").asBoolean(false)));
            }
        }
        return out;
    }

    /** The newest version without a known problem, if it's newer than {@code current}. */
    public static JsonNode newerGoodVersion(JsonNode catalogs, String instanceId, String current) {
        JsonNode dev = device(catalogs, instanceId);
        if (dev == null) return null;
        JsonNode good = null;
        JsonNode cur = null;
        for (JsonNode v : dev.path("versions")) {
            if (v.path("problemCode").asInt(0) == 0 && (good == null || v.path("date").asString().compareTo(good.path("date").asString()) > 0)) good = v;
            if (cur == null && v.path("version").asString().equals(current)) cur = v;
        }
        return good != null && (cur == null || good.path("date").asString().compareTo(cur.path("date").asString()) > 0) ? good : null;
    }

    public static int problemCode(JsonNode catalogs, String instanceId, String version) {
        JsonNode v = version(catalogs, instanceId, version);
        return v == null ? 0 : v.path("problemCode").asInt(0);
    }

    public static String problemText(JsonNode catalogs, int code) {
        JsonNode t = catalogs.path("drivers").path("problemText").get(String.valueOf(code));
        return t == null ? "Code " + code : t.asString();
    }

    /** Truthy problemCode of a catalog version (JS `?.problemCode`). */
    public static boolean versionHasProblem(JsonNode catalogs, String instanceId, String version) {
        JsonNode v = version(catalogs, instanceId, version);
        return v != null && v.path("problemCode").asInt(0) != 0;
    }
}
