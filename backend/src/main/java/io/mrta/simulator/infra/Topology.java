package io.mrta.simulator.infra;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;

/** Port of networkTopologyService.Topology: reachability over the uplink tree, recomputed each call. */
public final class Topology {

    public static final String PROBE = "HQ-CORE-SW01";

    public record Node(String id, String name, String type, String status, String ipAddress, String uplinkId, String uplinkName, boolean up,
            String reason) {
    }

    public record PathResult(boolean ok, String brokenAt, String reason, int hops) {
    }

    private final Map<String, Node> byName = new LinkedHashMap<>();
    private final Map<String, Node> byId = new LinkedHashMap<>();

    public Topology(List<Node> nodes) {
        for (Node n : nodes) {
            byName.put(n.name(), n);
            byId.put(n.id(), n);
        }
    }

    public Map<String, Node> byName() {
        return byName;
    }

    public Map<String, Node> byId() {
        return byId;
    }

    public List<Node> chain(String name) {
        List<Node> out = new ArrayList<>();
        Node n = byName.get(name);
        Set<String> seen = new HashSet<>();
        while (n != null && seen.add(n.id())) {
            out.add(n);
            n = n.uplinkId() == null ? null : byId.get(n.uplinkId());
        }
        return out;
    }

    public PathResult path(String from, String to) {
        List<Node> a = chain(from);
        List<Node> b = chain(to);
        if (a.isEmpty() || b.isEmpty()) {
            return new PathResult(true, null, null, 1);
        }
        Map<String, Integer> inB = new HashMap<>();
        for (int i = 0; i < b.size(); i++) {
            inB.putIfAbsent(b.get(i).id(), i);
        }
        int lcaA = -1;
        for (int i = 0; i < a.size(); i++) {
            if (inB.containsKey(a.get(i).id())) {
                lcaA = i;
                break;
            }
        }
        if (lcaA < 0) {
            lcaA = a.size() - 1;
        }
        int lcaB = inB.getOrDefault(a.get(lcaA).id(), b.size() - 1);
        List<Node> nodes = new ArrayList<>(a.subList(0, lcaA + 1));
        List<Node> tail = new ArrayList<>(b.subList(0, lcaB));
        java.util.Collections.reverse(tail);
        nodes.addAll(tail);
        Node broken = nodes.stream().filter(n -> !n.up()).findFirst().orElse(null);
        return new PathResult(broken == null, broken == null ? null : broken.name(), broken == null ? null : broken.reason(),
                Math.max(1, nodes.size() - 1));
    }

    public PathResult fromProbe(String name) {
        if (byName.containsKey(PROBE)) {
            return path(PROBE, name);
        }
        List<Node> c = chain(name);
        return path(c.isEmpty() ? name : c.get(c.size() - 1).name(), name);
    }

    public PathResult fromSite(String location, String to) {
        return path(siteSwitchFor(location), to);
    }

    public List<Node> children(String id) {
        return byId.values().stream().filter(n -> id.equals(n.uplinkId())).toList();
    }

    // ── lib/networkTopology.ts ──

    public static String siteSwitchFor(String location) {
        String l = location == null ? "" : location.toLowerCase(Locale.ROOT);
        if (l.contains("north yard")) return "NorthYard-SW01";
        if (l.contains("south")) return "SouthDepot-SW01";
        return "HQ-FLOOR2-SW02";
    }

    public static String siteNameFor(String resourceName, String location) {
        if (location != null && !location.isEmpty()) {
            String sw = siteSwitchFor(location);
            return sw.equals("NorthYard-SW01") ? "North Yard" : sw.equals("SouthDepot-SW01") ? "South Depot" : "Headquarters";
        }
        String n = resourceName.toLowerCase(Locale.ROOT);
        if (n.startsWith("northyard")) return "North Yard";
        if (n.startsWith("southdepot")) return "South Depot";
        if (n.startsWith("dr-site")) return "Disaster Recovery Site";
        return "Headquarters";
    }

    public static final List<String> NETWORK_TYPES = List.of("ROUTER", "SWITCH", "ACCESS_POINT", "VPN_GATEWAY");

    /** [capacity, used by non-share data] GB, or null for network gear. */
    public static double[] defaultVolumeFor(String type) {
        if ("FILE_SERVER".equals(type)) return new double[] {500, 180};
        if (NETWORK_TYPES.contains(type)) return null;
        return new double[] {120, 46};
    }
}
