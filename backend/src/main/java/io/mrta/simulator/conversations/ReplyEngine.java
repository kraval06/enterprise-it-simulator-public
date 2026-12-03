package io.mrta.simulator.conversations;

import io.mrta.simulator.conversations.SituationService.Line;
import io.mrta.simulator.conversations.SituationService.Observation;
import io.mrta.simulator.conversations.SituationService.Situation;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Port of employeeChat/ruleEngine.ts: the rule-based reply engine. Answers each question in the technician's message
 * from the Situation (live state), in the employee's own style; never claims a fix the state doesn't show.
 */
public final class ReplyEngine {

    private ReplyEngine() {
    }

    public record Action(String type, String deviceId) {
    }

    public record FollowUp(String reason, String deviceId) {
    }

    public record Reply(String text, List<Action> actions, FollowUp followUp, List<String> intents) {
    }

    private static final Pattern ENDED = Pattern.compile("[.!?…][\"”')]?$");
    private static final Pattern THANK = Pattern.compile("thank", Pattern.CASE_INSENSITIVE);
    private static final Pattern STARTS = Pattern.compile("starts ([^.?!]+)");
    private static final Pattern PRINT = Pattern.compile("print", Pattern.CASE_INSENSITIVE);

    static String cap(String s) {
        return s == null || s.isEmpty() ? s : Character.toUpperCase(s.charAt(0)) + s.substring(1);
    }

    /** Ends a sentence once. */
    static String end(String s) {
        String t = s.strip();
        return ENDED.matcher(t).find() ? t : t + ".";
    }

    static Observation failing(Situation s) {
        return s.observations().stream().filter(o -> o.observable() && !o.fixed()).findFirst()
                .orElseGet(() -> s.observations().stream().filter(o -> !o.fixed()).findFirst().orElse(null));
    }

    /** Messages the technician has sent since the employee last wrote. */
    static String pendingTechnicianText(Situation s) {
        List<String> out = new ArrayList<>();
        List<Line> c = s.conversation();
        for (int i = c.size() - 1; i >= 0; i--) {
            Line line = c.get(i);
            if ("EMPLOYEE".equals(line.author())) break;
            if ("TECHNICIAN".equals(line.author())) out.add(0, line.body());
        }
        return String.join("\n", out);
    }

    static List<String> previousEmployeeLines(Situation s) {
        return s.conversation().stream().filter(l -> "EMPLOYEE".equals(l.author())).map(Line::body).toList();
    }

    private record Turn(Situation s, String seed, List<String> avoid, List<String> sofar) {
    }

    private static boolean thanked(Turn t) {
        return t.sofar().stream().anyMatch(l -> THANK.matcher(l).find());
    }

    private static String pick(Turn t, String suffix, List<String> options) {
        return Persona.pick(t.seed() + suffix, options, t.avoid());
    }

    private static String byStyle(Situation s, Map<String, String> m) {
        return m.get(s.persona().style());
    }

    private static List<String> byStyleList(Situation s, Map<String, List<String>> m) {
        return m.get(s.persona().style());
    }

    static String statusNow(Turn t) {
        Situation s = t.s();
        Observation f = failing(s);
        if (s.observations().isEmpty()) {
            return pick(t, "manual", List.of("I can't really tell whether anything has changed from my side yet.", "Nothing looks different to me so far.",
                    "As far as I can see it's the same as before."));
        }
        if (!s.fixed() && s.incident() != null && List.of("IDENTIFIED", "MITIGATING").contains(s.incident().status()) && s.incident().announced() != null
                && !s.incident().announced().isEmpty()) {
            String now = f != null ? f.now() : "it still isn't working";
            return pick(t, "outage", List.of("I saw the update about " + s.incident().number() + ", so I'm guessing it's that, but " + end(now),
                    "Still the same here. Is this part of " + s.incident().number() + "? " + cap(now) + "."));
        }
        if (s.fixed()) {
            List<String> lines = s.observations().stream().filter(Observation::observable).map(Observation::fixedLine).toList();
            if (lines.isEmpty()) return s.observations().get(0).fixedLine();
            if (thanked(t)) return String.join(" ", lines);
            List<String> thanks = byStyleList(s, Map.of("detailed", List.of("Thank you — that's a big help.", "Thanks so much for sorting that out."), "brief",
                    List.of("Thanks.", "Cheers."), "nontechnical", List.of("Thank you so much!", "Oh good, thank you!"), "frustrated",
                    List.of("Finally — thank you.", "Good, thanks. Hopefully it stays that way."), "cooperative", List.of("Thanks for walking me through it.", "Thank you!")));
            return String.join(" ", lines) + " " + pick(t, "thx", thanks);
        }
        if (f == null) return "I'm not sure anything has changed.";
        if (!f.observable()) return cap(end(f.now())) + " I don't really know how to tell whether it's fixed from my end.";
        List<Observation> done = s.observations().stream().filter(o -> o.fixed() && o.observable()).toList();
        if (!done.isEmpty()) return String.join(" ", done.stream().map(Observation::fixedLine).toList()) + " But " + end(f.now());
        String err = f.error();
        String r = f.retryAction();
        String n = f.now();
        boolean reopened = s.reopenCount() > 0;
        List<String> options = err != null && !err.isEmpty()
                ? byStyleList(s, Map.of(
                        "detailed", List.of("I just " + r + " to be sure — it still says \"" + err + "\"", "I " + r + " a moment ago and got the same message: \"" + err + "\""),
                        "brief", List.of("Still \"" + err + "\"", "Same — \"" + err + "\""),
                        "nontechnical", List.of("I " + r + " like you said, but it still says \"" + err + "\"", "I tried again and it's the same \"" + err + "\" message, sorry."),
                        "frustrated", List.of(reopened ? "This is exactly what happened last time — \"" + err + "\" again" : "Still no luck — \"" + err + "\" again",
                                "Same thing, \"" + err + "\". This is really slowing me down."),
                        "cooperative", List.of("OK, I " + r + " just now — it still says \"" + err + "\"", "I " + r + " and it's still showing \"" + err + "\"")))
                : byStyleList(s, Map.of(
                        "detailed", List.of("I just " + r + " to be sure — " + n, "I " + r + " a moment ago, and " + n),
                        "brief", List.of("Still broken — " + n, "Same thing — " + n),
                        "nontechnical", List.of("I " + r + " like you said, but " + n, "I tried again and " + n),
                        "frustrated", List.of("Still no luck — " + n, reopened ? "This is exactly what happened last time — " + n : "Still the same, unfortunately — " + n),
                        "cooperative", List.of("OK, I " + r + " — " + n, "I " + r + " just now, and " + n)));
        return end(pick(t, "lead", options));
    }

    private static Observation findKind(Situation s, java.util.function.Predicate<Observation> p) {
        return s.observations().stream().filter(p).findFirst().orElse(null);
    }

    static String answer(String intent, Turn t) {
        Situation s = t.s();
        Persona p = s.persona();
        Observation f = failing(s);
        SituationService.Dev dev = s.device();
        switch (intent) {
            case "ask_error" -> {
                if (s.fixed() && !s.observations().isEmpty()) return pick(t, "noerr", List.of("There's no error anymore — it's working.", "No error now, it goes straight through."));
                String err = f != null ? f.error() : null;
                if (err == null || err.isEmpty()) return f != null ? "There isn't an actual error message — " + end(f.now()) : "I haven't seen an error message, no.";
                return byStyle(s, Map.of("detailed", "The exact message is: \"" + err + "\"", "brief", "It says \"" + err + "\"", "nontechnical",
                        "It says something like \"" + err + "\" — I'm not sure what that means.", "frustrated", "Same message as always: \"" + err + "\"", "cooperative",
                        "I copied it word for word: \"" + err + "\""));
            }
            case "ask_when" -> {
                if ("new_hire_onboarding".equals(s.scenarioId())) {
                    String start = null;
                    if (s.originalReport() != null) {
                        Matcher m = STARTS.matcher(s.originalReport());
                        if (m.find()) start = m.group(1);
                    }
                    return start != null && !start.isEmpty() ? "They start " + start + "." : "Their start date is in my first message.";
                }
                if ("REQ".equals(s.type())) return "I put the request in " + s.startedPhrase() + " — I need it as soon as you can manage.";
                String when = s.startedPhrase();
                return byStyle(s, Map.of("detailed", "It started " + when + ". It was fine before that.", "brief", "Since " + when + ".", "nontechnical",
                        "I think it was " + when + "? It was working before.", "frustrated", "Since " + when + ", and I've lost a lot of time over it.", "cooperative",
                        "It started " + when + "."));
            }
            case "ask_device" -> {
                if (dev == null) return "I don't think I have a work computer assigned to me right now.";
                String model = dev.model() != null && !dev.model().isEmpty() ? dev.model() + " " : "";
                String others = s.otherDeviceHostnames().isEmpty() ? "" : " I also have " + String.join(", ", s.otherDeviceHostnames()) + ", but that one's fine.";
                return (p.techSavvy() ? "It's my " + model + dev.kind() + ", " + dev.hostname() + "."
                        : "It's the " + model + dev.kind() + " IT gave me — the sticker on it says " + dev.hostname() + ".") + others;
            }
            case "ask_app" -> {
                if (s.app() != null && !s.app().isEmpty()) return "It's " + s.app() + ".";
                if (f != null) return "It's not one particular program — " + end(f.now());
                return "It's not about a particular program.";
            }
            case "ask_retry", "ask_working", "fix_claim" -> {
                return statusNow(t);
            }
            case "ask_restart" -> {
                if (dev == null) return "Restart what exactly — I'm not on a work computer at the moment.";
                return byStyle(s, Map.of("detailed", "Sure — restarting " + dev.hostname() + " now. I'll message you once it's back up.", "brief", "Restarting now.",
                        "nontechnical", "OK, I'm restarting it now. I'll let you know when it comes back on.", "frustrated", "Fine, restarting it again. I'll let you know.",
                        "cooperative", "Restarting now — give me a couple of minutes."));
            }
            case "ask_signin" -> {
                if (s.signInError() != null) return "When I type my password it says \"" + s.signInError() + "\"";
                if (s.cloudSignInError() != null) return "Windows lets me in fine, but Outlook and Teams say \"" + s.cloudSignInError() + "\"";
                return "Signing in works fine — I'm logged in right now.";
            }
            case "ask_access" -> {
                Observation o = findKind(s, x -> x.kind().equals("share_access"));
                if (o != null) return cap(end(o.now()));
                Observation net = findKind(s, x -> x.kind().equals("device_online") || x.kind().equals("dns_correct"));
                if (net != null && !net.fixed()) return "No — none of the shared drives open at the moment.";
                return "The shared drives I normally use open fine.";
            }
            case "ask_print" -> {
                Observation o = findKind(s, x -> x.kind().equals("printer_online")
                        || ((x.kind().equals("service_running") || x.kind().equals("service_not_disabled")) && PRINT.matcher(x.now()).find()));
                if (o != null) return cap(end(o.now()));
                return "Printing has been fine for me.";
            }
            case "ask_network" -> {
                Observation net = findKind(s, x -> x.kind().equals("device_online") || x.kind().equals("dns_correct"));
                if (net != null) return cap(end(net.now()));
                if (dev != null && !dev.ethernet() && !dev.wifi()) return "Now that you mention it, it says No internet.";
                return "The internet's working fine.";
            }
            case "ask_others" -> {
                if (s.affectsOthers()) return "Yes — everyone near me at " + (s.printerLocation() != null ? s.printerLocation() : s.employee().officeLocation())
                        + " has the same problem.";
                if ("share_access_denied".equals(s.scenarioId())) return "Everyone else on my team can open it — it's just me.";
                return pick(t, "others", List.of("As far as I know it's just me.", "I don't think so — nobody else has mentioned it.", "Just me, I think."));
            }
            case "ask_location" -> {
                return "I'm at " + s.employee().officeLocation() + ".";
            }
            case "ask_contact" -> {
                return "You can call me on extension " + s.employee().phoneExtension() + ".";
            }
            case "ask_remote" -> {
                if (dev != null && !dev.online()) return "That's fine with me, but I don't think my computer is even online right now.";
                return pick(t, "remote", List.of("Yes, go ahead and connect whenever you're ready.", "Sure, that's fine — I'll leave it alone while you're on.",
                        "Yes, I'm at my desk now."));
            }
            case "ask_close" -> {
                if (s.observations().isEmpty()) return "Yes, that's fine — thanks.";
                if (s.fixed()) return thanked(t) ? pick(t, "close", List.of("Yes, you can close it.", "Yes, go ahead and close it."))
                        : pick(t, "close", List.of("Yes, you can close it — thanks for your help!", "Yes, all good. Thanks!"));
                if (!s.observable()) return "I think so — nothing seems wrong on my end.";
                return "Please don't close it yet — " + end(f != null ? f.now() : "it's still not working");
            }
            case "ask_admin_info" -> {
                return p.techSavvy()
                        ? pick(t, "admin", List.of("I don't have a way to see that from my account, sorry.", "That's not something I can see on my end — you'd know better than me."))
                        : pick(t, "admin", List.of("I'm not sure what that is or where I'd find it, sorry.", "I don't know how to check that — I just use the computer!"));
            }
            case "run_command" -> {
                if (!(p.techSavvy() || p.style().equals("cooperative"))) return "I'm not really sure how to do that — where do I type it? I've never used the command window.";
                if (dev == null) return "I'm not at a work computer right now.";
                if (!dev.ethernet() && !dev.wifi()) return "I ran ipconfig — both Ethernet and Wi-Fi say \"Media disconnected\".";
                return "I ran ipconfig: IPv4 Address " + (dev.ipAddress() != null && !dev.ipAddress().isEmpty() ? dev.ipAddress() : "(none shown)") + ", and the DNS servers are "
                        + String.join(" and ", dev.dnsServers().split(",", -1)) + ".";
            }
            case "change_password" -> {
                Observation pw = findKind(s, x -> x.kind().equals("password_reset"));
                if (pw == null) return "My password is working fine, so I don't think I need to change it.";
                if (pw.fixed()) return "That worked — it made me choose a new password and I'm signed in.";
                return "I tried, but " + (pw.error() != null && !pw.error().isEmpty() ? "it still says \"" + pw.error() + "\"" : "nothing's changed yet") + ".";
            }
            case "ask_details" -> {
                if (f == null) return s.fixed() ? "Honestly it's all working now." : "Not much more to add, really — it's what I wrote in my first message.";
                String extra = byStyle(s, Map.of("detailed", " It happens every time, not just now and then.", "brief", "", "nontechnical",
                        " I haven't changed anything, as far as I know.", "frustrated", " It's every single time.", "cooperative", " Happy to try anything you suggest."));
                return cap(end(f.now())) + extra;
            }
            case "ask_justification" -> {
                boolean hasApp = s.app() != null && !s.app().isEmpty();
                if (hasApp || s.shareName() != null) {
                    String what = hasApp ? s.app() : s.shareUnc();
                    return (s.employee().manager() != null ? s.employee().manager() + " approved it" : "My manager approved it") + " — I need " + what + " for my work (I'm the "
                            + s.employee().jobTitle() + ").";
                }
                return s.employee().manager() != null ? "My manager is " + s.employee().manager() + ", if you need to check with them." : "I'm not sure who'd need to approve that.";
            }
            case "thanks" -> {
                return pick(t, "thanks", List.of("Thanks!", "Thank you.", "Appreciate it."));
            }
            default -> {
                return null;
            }
        }
    }

    static String clarification(Turn t) {
        List<String> options = byStyleList(t.s(), Map.of(
                "detailed", List.of("Sorry, I'm not quite following — what would you like me to try or check?", "I'm not sure I understand. Could you tell me exactly what you need me to do?"),
                "brief", List.of("Sorry, not sure what you mean?", "What do you need me to do?"),
                "nontechnical", List.of("Sorry, I'm not very technical — could you explain what you'd like me to do?", "I'm not sure what you mean. Is there something you want me to click on?"),
                "frustrated", List.of("I'm not sure what you're asking. What do you need from me?", "Sorry, what do you mean? I just need this working."),
                "cooperative", List.of("Happy to help, but I'm not sure what you mean — what should I do?", "Could you clarify what you'd like me to check?")));
        return pick(t, "clarify", options);
    }

    /** Builds a reply to everything the technician has said since the employee last wrote. */
    public static Reply reply(Situation s) {
        String text = pendingTechnicianText(s);
        List<String> avoid = previousEmployeeLines(s);
        String seed = s.ticketId() + ":" + s.conversation().size();
        List<String> parts = new ArrayList<>();
        Turn t = new Turn(s, seed, avoid, parts);
        List<String> intents = Intents.detectIntents(text);
        Persona p = s.persona();
        List<Action> actions = new ArrayList<>();
        FollowUp followUp = null;

        List<String> substantive = intents.stream().filter(i -> !i.equals("greeting") && !i.equals("thanks")).toList();
        if (substantive.isEmpty() && !intents.contains("thanks")) {
            if (intents.contains("greeting") && !Intents.isQuestionLike(text)) intents = List.of("greeting", "ask_working");
            else parts.add(clarification(t));
        }

        boolean confused = p.style().equals("nontechnical") && Intents.usesJargon(text) && !intents.contains("run_command");
        if (confused && !substantive.isEmpty()) parts.add(pick(t, "jargon", List.of("I'm not sure I followed all of that, but here's what I can tell you.", "Some of that went over my head, sorry!")));

        Set<String> seen = new HashSet<>();
        for (String intent : intents) {
            String line = answer(intent, t);
            if (line == null || line.isEmpty() || seen.contains(line)) continue;
            seen.add(line);
            parts.add(end(line));
            if (intent.equals("ask_restart") && s.device() != null) {
                actions.add(new Action("restart_device", s.device().id()));
                followUp = new FollowUp("after_restart", s.device().id());
            }
        }

        String greeting = intents.contains("greeting") && !p.style().equals("brief") ? pick(t, "hi", List.of("Hi!", "Hello!", "Hi there!")) + " " : "";
        String body = String.join(p.style().equals("brief") ? " " : p.style().equals("detailed") ? "\n\n" : " ", parts);
        String signOff = p.signOff() != null && !p.style().equals("brief") && parts.size() > 1 && !(thanked(t) && THANK.matcher(p.signOff()).find()) ? "\n\n" + p.signOff() : "";
        return new Reply((greeting + body + signOff).strip(), actions, followUp, intents);
    }

    /** The message after an action finishes, e.g. the computer has come back from a restart. */
    public static Reply followUp(Situation s, String reason) {
        String seed = s.ticketId() + ":" + s.conversation().size() + ":follow";
        List<String> avoid = previousEmployeeLines(s);
        boolean online = s.device() != null && s.device().online();
        String back = online ? Persona.pick(seed + "back", List.of("OK, it's back up.", "It's restarted.", "Back on now."), avoid)
                : "It restarted, but it still says there's no internet.";
        String now = online || s.observations().stream().noneMatch(o -> o.kind().equals("device_online")) ? statusNow(new Turn(s, seed, avoid, new ArrayList<>())) : "";
        return new Reply(now.isEmpty() ? back : back + " " + now, List.of(), null, List.of("after_restart".equals(reason) ? "ask_restart" : "ask_working"));
    }
}
