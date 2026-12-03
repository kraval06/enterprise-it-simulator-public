package io.mrta.simulator.conversations;

import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Port of employeeChat/intents.ts: what a technician's message asks for. Rule-based and multi-intent, every clause is
 * checked and intents keep the order they were asked in.
 */
public final class Intents {

    private Intents() {
    }

    private static Map.Entry<String, Pattern> p(String intent, String re) {
        return Map.entry(intent, Pattern.compile(re));
    }

    static final List<Map.Entry<String, Pattern>> PATTERNS = List.of(
            p("run_command", "\\b(ipconfig|run (the )?(command|cmd|powershell)|open (a )?(command prompt|cmd|powershell)|whoami|hostname command)\\b"),
            p("change_password", "\\b(temporary password|temp password|set (a )?new password|change (your |the )?password|new password)\\b"),
            p("ask_restart", "\\b(restart|reboot|turn (it |your \\w+ )?off and (back )?on|power ?cycle|shut ?down)\\b"),
            p("fix_claim", "\\b(i('ve| have| just)? (unlocked|reset|re-?set|installed|fixed|enabled|re-?enabled|added|granted|restarted|deployed|updated|rolled back|changed|removed|repaired|rotated|assigned|joined|unblocked|cleared|turned)|(should|ought to) (be |now )?(work|fixed|good|sorted|resolved|back)|(it'?s|you'?re|everything'?s) (all )?(set|sorted|done|fixed)|all set|that should do it|been (fixed|resolved|unlocked|reset|installed|granted))\\b"),
            p("ask_retry", "\\b(try (again|it|now|opening|to|signing|logging|printing|launching|accessing|connecting|reconnecting)|try that|give it (a|another) (try|go|shot)|re-?try|test it|can you (check|test|see if)|could you (check|test|see if)|have a go|one more time|(can|could|would) you (open|access|use|get into|reach|load|launch|start|sign into|log into) (it|that|them|the|your|outlook|teams)|(how|what) about now|and now|(send|print) (a |another )?test( page)?|print (it|something|a page|that) (again|now)?)\\b"),
            p("ask_working", "\\b((is|does|did) (it|that|everything|this) (work|working|fixed|better|ok|okay|still)|working (now|again)|any (better|luck|change)|still (happening|broken|seeing|getting|having|not|the same)|is it (sorted|resolved|fixed)|fixed (now|for you)|resolve[ds]? (it|the issue|your issue))\\b"),
            p("ask_error", "\\b(error|message|what (exactly )?(does|did|do) (it|the screen|you) (exactly )?(say|show|see)|on (the |your )?screen|what (exactly )?happens|exact (wording|text)|screenshot|pop-?up|dialog|warning)\\b"),
            p("ask_when", "\\b(when did|when (do|does|will|would) (they|he|she|you|it) (start|need|begin|have to)|start date|first day|by when|deadline|how soon|how long|since when|when (was|were|has|have)|first (notice|start|happen)|start(ed)? (happening|doing|showing)|begin|began|last (worked|time it worked))\\b"),
            p("ask_device", "\\b((what|which) (computer|device|laptop|pc|machine|desktop|workstation)|computer name|hostname|device name|asset tag|serial number|what are you (using|on))\\b"),
            p("ask_app", "\\b((what|which) (app|application|software|program|tool|version)|name of the (app|software|program)|what (do you|are you trying to) (need|open|install|use))\\b"),
            p("ask_signin", "\\b(sign(ed)? ?in|log(ged)? ?(in|on)|logon|locked|lock(ed)? out|password|credentials)\\b"),
            p("ask_access", "\\b(access|open the (folder|drive|share|files?)|shared drive|network drive|share\\b|folder|\\\\\\\\[a-z0-9]|mapped drive|permission)"),
            p("ask_print", "\\bprint(er|ing|s)?\\b"),
            p("ask_network", "\\b(internet|wi-?fi|network|connect(ed|ion|ivity)?|website|web ?site|online|offline|vpn|ethernet|cable)\\b"),
            p("ask_others", "\\b(anyone else|any(one|body) (around|near)|others?|colleagues|co-?workers|team ?mates|just you|only you|whole (team|office|floor)|everyone)\\b"),
            p("ask_location", "\\b(where are you|which (office|floor|building|site|station)|your (location|desk)|where('s| is) (your|the) (desk|office))\\b"),
            p("ask_contact", "\\b(phone|extension|call you|best number|reach you|number to call)\\b"),
            p("ask_remote", "\\b(remote (in|into|session|access|control|on)|connect (in )?to your (computer|pc|laptop|machine)|quick assist|screen ?share|take control|available (now|for)|good time)\\b"),
            p("ask_close", "\\b((ok|okay|alright|fine) (to|if (i|we)) close|can (i|we) close|close (this|the|your) (ticket|request|incident|out)|mark (this|it) (as )?(resolved|closed)|anything else (i|we) can)\\b"),
            p("ask_admin_info", "\\b(security group|ad group|groups? (are you|you('re| are)) in|group membership|intune|enrolled|enrol?ment|compliance (status|policy)|ip address|dns|gateway|subnet|mac address|distinguished name|\\bou\\b|organizational unit|event (log|viewer)|error code|kb\\d{6,}|registry|gpo|group policy)\\b"),
            p("ask_details", "\\b(describe|tell me (more|what)|more (detail|details|info|information)|explain|walk me through|what exactly)\\b"),
            p("ask_justification", "\\b(why do you need|business (reason|justification|need)|approv(al|ed|e)|who approved|manager|license|cost cent(er|re))\\b"),
            p("thanks", "\\b(thanks|thank you|cheers|appreciate)\\b"),
            p("greeting", "^(hi|hello|hey|good (morning|afternoon|evening)|greetings)\\b"));

    /** Words a nontechnical employee won't follow. */
    static final Pattern JARGON = Pattern.compile("\\b(dns|ipconfig|gpupdate|flushdns|cmd|powershell|registry|regedit|cache|credential manager|spooler|driver|device manager|"
            + "adapter|ip address|subnet|gateway|bitlocker|intune|entra|active directory|ad account|group policy|sfc|dism|vpn client|ntfs|unc path|kerberos|token|certificate)\\b",
            Pattern.CASE_INSENSITIVE);
    static final Pattern QUESTION = Pattern.compile("\\?|\\b(can|could|would|will|do|does|did|is|are|have|has|please|let me know)\\b", Pattern.CASE_INSENSITIVE);
    private static final Pattern CLAUSES = Pattern.compile("(?<=[?.!])\\s+|\\n+|;\\s*");

    /** All intents in the message, in the order they first appear. */
    public static List<String> detectIntents(String message) {
        String text = message.toLowerCase(Locale.ROOT);
        List<String> found = new ArrayList<>();
        for (String raw : CLAUSES.split(text, -1)) {
            String clause = raw.strip();
            if (clause.isEmpty()) continue;
            List<long[]> hits = new ArrayList<>(); // [index, patternOrder]
            for (int k = 0; k < PATTERNS.size(); k++) {
                Matcher m = PATTERNS.get(k).getValue().matcher(clause);
                if (m.find()) hits.add(new long[] {m.start(), k});
            }
            hits.sort((a, b) -> Long.compare(a[0], b[0])); // stable: ties keep pattern order, as Array.sort does
            for (long[] h : hits) {
                String intent = PATTERNS.get((int) h[1]).getKey();
                if (!found.contains(intent)) found.add(intent);
            }
        }
        Set<String> drop = new LinkedHashSet<>();
        if (found.contains("run_command")) {
            drop.add("ask_network");
            drop.add("ask_admin_info");
        }
        if (found.contains("change_password")) drop.add("ask_signin");
        if (found.contains("ask_restart")) drop.add("ask_retry");
        if (found.contains("fix_claim") || found.contains("ask_retry")) drop.add("ask_working");
        if (found.contains("ask_error") && found.contains("ask_details")) drop.add("ask_details");
        if (found.stream().anyMatch(i -> !i.equals("greeting") && !i.equals("thanks"))) drop.add("thanks");
        return found.stream().filter(i -> !drop.contains(i)).toList();
    }

    public static boolean usesJargon(String message) {
        return JARGON.matcher(message).find();
    }

    public static boolean isQuestionLike(String message) {
        return QUESTION.matcher(message).find();
    }
}
