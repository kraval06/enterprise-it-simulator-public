package io.mrta.simulator.conversations;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Map;
import java.util.regex.Pattern;

/**
 * Port of employeeChat/persona.ts: a requester's communication style, derived deterministically from the employee (same
 * person, same voice). Styles change wording and willingness to do technical steps, never the facts.
 */
public record Persona(String style, boolean techSavvy, double speedFactor, String signOff) {

    static final List<String> STYLES = List.of("detailed", "brief", "nontechnical", "frustrated", "cooperative");
    static final Map<String, Double> SPEED = Map.of("detailed", 1.25, "brief", 0.7, "nontechnical", 1.15, "frustrated", 0.8, "cooperative", 1.0);
    private static final Pattern TECH_JOB = Pattern.compile("engineer|analyst|technician|developer|administrator|it ", Pattern.CASE_INSENSITIVE);

    /** FNV-1a over UTF-16 code units, as an unsigned 32-bit value. */
    public static long hash(String text) {
        int h = 0x811c9dc5;
        for (int i = 0; i < text.length(); i++) {
            h ^= text.charAt(i);
            h *= 0x01000193;
        }
        return h & 0xffffffffL;
    }

    public static Persona of(String employeeId, String firstName, String jobTitle, String departmentName) {
        long h = hash(employeeId);
        boolean technicalJob = "Information Technology".equals(departmentName) || TECH_JOB.matcher(jobTitle == null ? "" : jobTitle).find();
        String style = technicalJob ? List.of("detailed", "brief", "cooperative").get((int) (h % 3)) : STYLES.get((int) (h % STYLES.size()));
        List<String> options = switch (style) {
            case "detailed" -> Arrays.asList("Thanks,\n" + firstName, "Best,\n" + firstName);
            case "brief" -> Arrays.asList(null, null, "Thx");
            case "nontechnical" -> Arrays.asList("Thank you!\n" + firstName, "Thanks so much!");
            case "frustrated" -> Arrays.asList(null, firstName);
            default -> Arrays.asList("Thanks,\n" + firstName, "Thanks for your help!");
        };
        return new Persona(style, technicalJob || style.equals("detailed"), SPEED.get(style), options.get((int) ((h >>> 8) % options.size())));
    }

    /** Deterministic variant pick, avoiding any variant already used in {@code avoid} (earlier messages). */
    public static String pick(String seed, List<String> variants, List<String> avoid) {
        List<String> fresh = new ArrayList<>();
        for (String v : variants) if (avoid.stream().noneMatch(a -> a.contains(v))) fresh.add(v);
        List<String> pool = fresh.isEmpty() ? variants : fresh;
        return pool.get((int) (hash(seed) % pool.size()));
    }
}
