package io.mrta.simulator.hints;

import java.util.ArrayList;
import java.util.List;

/** One hint body (ticketHintService.ts Body / shareHints.ts HintBody): everything except the ticket-level fields. */
public final class HintBody {

    public record Tool(String appId, String name) {
    }

    public record Affected(String label, String value) {
    }

    public String scenario;
    public String direction;
    public String rootCause;
    public List<Affected> affected = new ArrayList<>();
    public Tool tool;
    public List<String> diagnosis = new ArrayList<>();
    public List<String> fix = new ArrayList<>();
    public List<String> powershell = new ArrayList<>();
    public List<String> verify = new ArrayList<>();
    /** null = undefined (omitted from the response). */
    public String note;
    public String kbTitle;

    static HintBody of(String scenario, String direction, String rootCause, List<Affected> affected, Tool tool, List<String> diagnosis, List<String> fix,
            List<String> powershell, List<String> verify) {
        HintBody b = new HintBody();
        b.scenario = scenario;
        b.direction = direction;
        b.rootCause = rootCause;
        b.affected = new ArrayList<>(affected);
        b.tool = tool;
        b.diagnosis = new ArrayList<>(diagnosis);
        b.fix = new ArrayList<>(fix);
        b.powershell = new ArrayList<>(powershell);
        b.verify = new ArrayList<>(verify);
        return b;
    }

    HintBody note(String n) {
        note = n;
        return this;
    }

    HintBody kb(String t) {
        kbTitle = t;
        return this;
    }

    static Affected a(String label, String value) {
        return new Affected(label, value);
    }
}
