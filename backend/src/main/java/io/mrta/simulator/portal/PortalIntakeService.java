package io.mrta.simulator.portal;

import io.mrta.simulator.common.ids.Ids;
import io.mrta.simulator.common.tenancy.Db;
import io.mrta.simulator.simaudit.AuditEvent;
import io.mrta.simulator.domain.model.Employee;
import io.mrta.simulator.domain.model.SimulationSession;
import io.mrta.simulator.domain.model.Ticket;
import io.mrta.simulator.domain.model.TicketActivity;
import io.mrta.simulator.domain.model.TicketComment;
import io.mrta.simulator.scenarios.BuiltScenario;
import io.mrta.simulator.scenarios.Rng;
import io.mrta.simulator.scenarios.ScenarioContext;
import io.mrta.simulator.scenarios.ScenarioDef;
import io.mrta.simulator.scenarios.ScenarioEngine;
import io.mrta.simulator.scenarios.ScenarioRegistry;
import io.mrta.simulator.scenarios.ScenarioRejected;
import io.mrta.simulator.simidentity.SimActor;
import io.mrta.simulator.tickets.ResolutionValidator;
import io.mrta.simulator.tickets.TicketResolutionService;
import io.mrta.simulator.tickets.TicketService;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;
import tools.jackson.databind.ObjectMapper;

/**
 * Port of portalTicketService.ts. A portal report becomes a real Service Desk ticket and, where the simulator can
 * honestly model it, is tied to a real fault and its validator:
 * <ol>
 * <li>Topic: free text (plus the chosen category) matched against topics built from the scenarios' symptom families.</li>
 * <li>EXISTING_FAULT: an open, still-failing ticket in that topic about this employee gets the report linked to it.</li>
 * <li>SIMULATED_FAULT: otherwise, if the employee confirmed the topic, a scenario from it is applied to the employee's
 * OWN resources, verified in the same transaction, or rolled back.</li>
 * <li>MANUAL_TRIAGE: anything else becomes an ordinary ticket with no validator.</li>
 * </ol>
 */
@Service
public class PortalIntakeService {

    private static final Logger log = LoggerFactory.getLogger(PortalIntakeService.class);

    public record Topic(String id, String label, Pattern keywords, String portalCategory, List<String> symptoms, List<String> scenarioIds) {
    }

    private static Pattern ci(String re) {
        return Pattern.compile(re, Pattern.CASE_INSENSITIVE);
    }

    public static final List<Topic> PORTAL_TOPICS = List.of(
            new Topic("printing", "printing", ci("\\b(print\\w*|toner|spooler|paper jam)\\b"), "Printing", List.of("cant_print"),
                    List.of("print_spooler_stopped", "printer_offline", "spooler_disabled")),
            new Topic("wifi", "Wi-Fi", ci("\\b(wi-?fi|wireless)\\b"), null, List.of("wifi_broken"), List.of()),
            new Topic("network", "network connection",
                    ci("\\b(internet|network|ethernet|offline|no connection|can'?t connect|cannot connect|disconnected|websites?|dns)\\b"), "Network", List.of("no_network"),
                    List.of("device_offline", "dns_misconfigured", "network_multi_fault")),
            new Topic("vpn", "VPN", ci("\\bvpn\\b"), null, List.of("vpn_fails"), List.of()),
            new Topic("signin", "signing in", ci("\\b(sign[- ]?in|log ?in|logon|log on|locked out|lockout|password|account (is )?(locked|disabled|expired))\\b"),
                    "Account Access", List.of("signin_fails"), List.of("account_lockout", "password_reset", "account_disabled_return", "account_expired",
                            "entra_signin_blocked", "lockout_and_password_reset")),
            new Topic("email", "Outlook and email", ci("\\b(outlook|e-?mails?|mailbox|inbox)\\b"), "Email", List.of("outlook_broken", "outlook_prompts", "mail_stuck"),
                    List.of()),
            new Topic("teams", "Microsoft Teams", ci("\\bteams\\b"), null, List.of("teams_broken"), List.of()),
            new Topic("slow", "a slow computer", ci("\\b(slow|sluggish|freez\\w*|hangs?|lag\\w*|takes forever)\\b"), null, List.of("slow_computer"), List.of()),
            new Topic("drive", "a shared or mapped drive", ci("\\b(shared drive|network drive|mapped drive|[a-z]: ?drive|file share|shared folder)\\b"), null,
                    List.of("drive_missing"), List.of()),
            new Topic("audio", "sound", ci("\\b(sound|audio|speakers?|no volume)\\b"), null, List.of("no_audio"), List.of()),
            new Topic("camera", "the camera", ci("\\b(camera|webcam)\\b"), null, List.of("camera_broken"), List.of("webcam_code10")),
            new Topic("bluetooth", "Bluetooth or a headset", ci("\\b(bluetooth|headset|headphones|earbuds)\\b"), null, List.of("headset_broken"), List.of()),
            new Topic("touchpad", "the touchpad", ci("\\b(touch ?pad|trackpad|cursor)\\b"), null, List.of("touchpad_broken"), List.of()),
            new Topic("updates", "Windows Update", ci("\\b(windows update|updates?)\\b"), null, List.of("updates_fail"), List.of("windows_update_stalled")),
            new Topic("display", "the display", ci("\\b(screen|display|resolution|yellow|colou?rs?|night light)\\b"), null, List.of("display_color"),
                    List.of("display_resolution_wrong")),
            new Topic("office", "Microsoft Office", ci("\\b(office|word|excel|powerpoint|activat\\w*|unlicensed)\\b"), null, List.of("office_unlicensed"),
                    List.of("office_quick_repair")),
            new Topic("usb", "USB storage", ci("\\b(usb|flash drive|thumb drive)\\b"), null, List.of(), List.of("usb_storage_blocked")));

    /** Within a topic, scenarios whose fault matches the employee's own words are tried first. */
    private static final Map<String, Pattern> PREFER = Map.of(
            "account_lockout", ci("\\block(ed)?\\b|lockout|locked out"),
            "account_disabled_return", ci("\\bdisabled\\b|back from leave|returned from"),
            "password_reset", ci("forgot|reset my password|new password"),
            "account_expired", ci("expired? account|account (has )?expired"),
            "entra_signin_blocked", ci("blocked|microsoft 365|office\\.com|portal\\.office"),
            "print_spooler_stopped", ci("nothing (comes out|prints|happens)|spool|stuck|not printing|won'?t print"),
            "printer_offline", ci("\\boffline\\b|printer (is )?(down|not responding)"),
            "spooler_disabled", ci("keeps stopping|disabled"),
            "device_offline", ci("no (network|internet|connection)|can'?t connect|cannot connect|not connected|disconnected|cable|ethernet"),
            "dns_misconfigured", ci("websites?|intranet|dns|can'?t find|names?"));

    private static final Set<String> NEVER_FROM_PORTAL = Set.of("new_hire_onboarding");

    private final Db db;
    private final ScenarioRegistry registry;
    private final ScenarioEngine engine;
    private final ResolutionValidator validator;
    private final TicketResolutionService resolution;
    private final TicketService tickets;
    private final ObjectMapper mapper;
    private final TransactionTemplate tx;

    public PortalIntakeService(Db db, ScenarioRegistry registry, ScenarioEngine engine, ResolutionValidator validator, TicketResolutionService resolution,
            TicketService tickets, ObjectMapper mapper, PlatformTransactionManager txm) {
        this.db = db;
        this.registry = registry;
        this.engine = engine;
        this.validator = validator;
        this.resolution = resolution;
        this.tickets = tickets;
        this.mapper = mapper;
        this.tx = new TransactionTemplate(txm);
    }

    public List<ScenarioDef> topicScenarios(Topic topic) {
        return registry.all().stream().filter(s -> !s.internal() && !NEVER_FROM_PORTAL.contains(s.id())).filter(s -> {
            String symptom = registry.symptomOf(s.id());
            return (symptom != null && topic.symptoms().contains(symptom)) || topic.scenarioIds().contains(s.id());
        }).toList();
    }

    /** Which supported topic a report is about (keywords first, then the category), or null. */
    public static Topic classifyReport(String category, String shortDescription, String description) {
        String text = (shortDescription == null ? "" : shortDescription) + " " + (description == null ? "" : description);
        for (Topic t : PORTAL_TOPICS) if (t.keywords().matcher(text).find()) return t;
        for (Topic t : PORTAL_TOPICS) if (t.portalCategory() != null && t.portalCategory().equals(category)) return t;
        return null;
    }

    /** For the portal form: what the report looks like it's about, in the employee's words. */
    public static Map<String, Object> describeClassification(String category, String shortDescription, String description) {
        Topic topic = classifyReport(category, shortDescription, description);
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("topic", topic != null ? topic.id() : null);
        out.put("label", topic != null ? topic.label() : null);
        out.put("message", topic != null ? "This sounds like a problem with " + topic.label() + ". If that's right, IT can check it against your account and computer automatically."
                : "We couldn't match this to a problem IT can check automatically. A technician will review it.");
        return out;
    }

    record Own(List<String> deviceIds, Set<String> all) {
    }

    /** Ids that belong to this employee: their own id, their computers, printers mapped on them. */
    private Own ownResourceIds(String employeeId) {
        List<String> deviceIds = db.list("select d.id from Device d where d.environmentId = :env and d.assignedEmployeeId = :e and d.retired = false order by d.id", String.class,
                "e", employeeId);
        Set<String> all = new HashSet<>(deviceIds);
        all.add(employeeId);
        if (!deviceIds.isEmpty())
            all.addAll(db.list("select p.printerId from DevicePrinter p where p.environmentId = :env and p.deviceId in :d", String.class, "d", deviceIds));
        return new Own(deviceIds, all);
    }

    /** An open ticket whose fault (still failing) is in this topic and about this employee. Call inside a transaction. */
    Ticket findExistingFault(String employeeId, Topic topic, String preferDeviceId) {
        List<String> scenarioIds = topicScenarios(topic).stream().map(ScenarioDef::id).toList();
        if (scenarioIds.isEmpty()) return null;
        Own own = ownResourceIds(employeeId);
        List<Ticket> open = db.list("from Ticket t where t.environmentId = :env and t.archived = false and t.status not in ('RESOLVED', 'CLOSED') and t.resolutionCheck is not null"
                + " and t.scenarioId in :s order by t.createdAt desc, t.id", Ticket.class, "s", scenarioIds);
        List<Ticket> mine = new ArrayList<>(open.stream().filter(t -> employeeId.equals(t.getRequestingEmployeeId())
                || resolution.ticketResourceIds(t).stream().anyMatch(own.all()::contains)).toList());
        // The original report first (not another linked portal copy), then the chosen device.
        mine.sort(Comparator.<Ticket>comparingInt(t -> t.getLinkedTicketId() != null ? 1 : 0)
                .thenComparingInt(t -> java.util.Objects.equals(preferDeviceId, t.getAffectedDeviceId()) ? 0 : 1));
        for (Ticket t : mine) if (!validator.validateResolution(t.getResolutionCheck()).ok()) return t;
        return null;
    }

    public record PortalReport(String type, String shortDescription, String description, String category, String priority, String urgency, int slaHours,
            String affectedDeviceId, boolean confirmTopic) {
    }

    record Link(String match, String resolutionCheck, String scenarioId, String scenarioDataJson, String difficulty, String linkedTicketId, String affectedDeviceId,
            String affectedAssetId) {

        static Link manual() {
            return new Link("MANUAL_TRIAGE", null, null, null, null, null, null, null);
        }
    }

    private Ticket writeTicket(Employee employee, SimActor actor, PortalReport report, String sessionId, Link link) {
        Instant now = Instant.now().truncatedTo(ChronoUnit.MILLIS);
        String number = tickets.nextTicketNumber(report.type());
        Ticket t = db.persist(new Ticket(Db.env(), Ids.newId()).setNumber(number).setType(report.type()).setShortDescription(report.shortDescription())
                .setDescription(report.description()).setCategory(report.category()).setPriority(report.priority()).setImpact("Individual").setUrgency(report.urgency())
                .setRequestingEmployeeId(employee.getId()).setAffectedDeviceId(link.affectedDeviceId() != null ? link.affectedDeviceId() : report.affectedDeviceId())
                .setAffectedAssetId(link.affectedAssetId()).setLocation(employee.getOfficeLocation()).setSlaDeadline(now.plusMillis(report.slaHours() * 3_600_000L))
                .setSource("PORTAL").setSessionId(sessionId).setResolutionCheck(link.resolutionCheck()).setScenarioId(link.scenarioId())
                .setScenarioDataJson(link.scenarioDataJson()).setDifficulty(link.difficulty()).setIntakeMatch(link.match()).setLinkedTicketId(link.linkedTicketId())
                .setCreatedAt(now).setUpdatedAt(now));
        db.persist(new TicketActivity(Db.env(), Ids.newId()).setTicketId(t.getId()).setActor(employee.getDisplayName()).setAction("CREATED")
                .setDetails("Ticket " + number + " submitted through the employee portal").setTimestamp(Instant.now()));
        db.persist(new AuditEvent(Db.env(), Ids.newId(), actor.id(), actor.displayName(), "CREATE_TICKET", "Ticket", t.getId(),
                number + " (portal, " + link.match().toLowerCase(Locale.ROOT).replaceFirst("_", " ") + ")", true, employee.getId()));
        return t;
    }

    private void note(String ticketId, String body) {
        db.persist(new TicketComment(Db.env(), Ids.newId()).setTicketId(ticketId).setAuthorType("SYSTEM").setAuthorName("Portal Intake").setVisibility("INTERNAL").setBody(body));
    }

    public record Intake(Ticket ticket, String match) {
    }

    /** Creates the ticket for a portal report (see the class comment for the three outcomes). */
    public Intake intakePortalReport(Employee employee, SimActor actor, PortalReport report) {
        String sessionId = tx.execute(s -> db.first("from SimulationSession s where s.environmentId = :env and s.status in ('ACTIVE', 'PAUSED') order by s.id",
                SimulationSession.class).map(SimulationSession::getId).orElse(null));
        Topic topic = report.confirmTopic() ? classifyReport(report.category(), report.shortDescription(), report.description()) : null;
        if (topic != null) {
            // 2. The fault already exists: link to it.
            Ticket linked = tx.execute(s -> {
                Ticket existing = findExistingFault(employee.getId(), topic, report.affectedDeviceId());
                if (existing == null) return null;
                Ticket t = writeTicket(employee, actor, report, sessionId, new Link("EXISTING_FAULT", existing.getResolutionCheck(), existing.getScenarioId(),
                        existing.getScenarioDataJson(), existing.getDifficulty(), existing.getId(),
                        report.affectedDeviceId() != null ? report.affectedDeviceId() : existing.getAffectedDeviceId(), existing.getAffectedAssetId()));
                note(t.getId(), "Automatically validated. This report is about the same underlying issue as " + existing.getNumber()
                        + ", which is still open, so no second fault was created. Both tickets resolve automatically once the issue is fixed.");
                db.persist(new TicketActivity(Db.env(), Ids.newId()).setTicketId(existing.getId()).setActor("Portal Intake").setAction("RELATED_REPORT")
                        .setDetails(employee.getDisplayName() + " reported the same issue through the portal: " + t.getNumber()).setTimestamp(Instant.now()));
                db.flush();
                return t;
            });
            if (linked != null) return new Intake(linked, "EXISTING_FAULT");
            // 3. Apply a supported scenario to the employee's own resources, if one fits safely.
            Ticket created = instantiateForEmployee(employee, actor, report, topic, sessionId);
            if (created != null) return new Intake(created, "SIMULATED_FAULT");
        }
        // 4. Manual triage.
        Ticket t = tx.execute(s -> {
            Ticket w = writeTicket(employee, actor, report, sessionId, Link.manual());
            note(w.getId(), "Manual triage. " + (topic != null
                    ? "The report sounds like " + topic.label()
                            + ", but no matching fault exists on the requester's account or computers and none could be applied safely right now."
                    : report.confirmTopic() ? "The report didn't match a problem the simulator can validate automatically."
                            : "The requester said the suggested topic didn't describe their problem.")
                    + " No automated validator is attached: investigate, then resolve with notes (cause, action, verification).");
            db.flush();
            return w;
        });
        return new Intake(t, "MANUAL_TRIAGE");
    }

    private Ticket instantiateForEmployee(Employee employee, SimActor actor, PortalReport report, Topic topic, String sessionId) {
        record Prep(Set<String> busy, Own own) {
        }
        Prep prep = tx.execute(s -> {
            if (engine.excludedRequesterIds(sessionId).contains(employee.getId())) return null;
            Set<String> busy = engine.busyResourceIds();
            if (busy.contains(employee.getId())) return null; // one active simulated fault per person (engine rule)
            Own own = ownResourceIds(employee.getId());
            // Everyone else and every computer they don't own is off limits to the pickers.
            busy.addAll(db.list("select e.id from Employee e where e.environmentId = :env and e.id <> :me", String.class, "me", employee.getId()));
            busy.addAll(db.list("select d.id from Device d where d.environmentId = :env", String.class).stream().filter(id -> !own.deviceIds().contains(id)).toList());
            return new Prep(busy, own);
        });
        if (prep == null) return null;
        Rng rng = new Rng(Rng.randomSeed());
        String text = report.shortDescription() + " " + report.description();
        List<ScenarioDef> all = topicScenarios(topic);
        List<ScenarioDef> preferred = all.stream().filter(s -> PREFER.containsKey(s.id()) && PREFER.get(s.id()).matcher(text).find()).toList();
        List<ScenarioDef> candidates = new ArrayList<>(preferred);
        candidates.addAll(rng.shuffle(all.stream().filter(s -> !preferred.contains(s)).toList()));
        for (ScenarioDef scenario : candidates) {
            try {
                Ticket t = tx.execute(s -> {
                    BuiltScenario built = scenario.create(new ScenarioContext(rng, prep.busy(), Instant.now(), actor));
                    if (built == null) return null;
                    var st = built.ticket();
                    if (!employee.getId().equals(st.requestingEmployeeId())) throw new ScenarioRejected(scenario.id() + ": picked someone other than the reporter");
                    if (st.affectedDeviceId() != null && !prep.own().deviceIds().contains(st.affectedDeviceId()))
                        throw new ScenarioRejected(scenario.id() + ": picked a computer the reporter doesn't own");
                    if (report.affectedDeviceId() != null && st.affectedDeviceId() != null && !st.affectedDeviceId().equals(report.affectedDeviceId()))
                        throw new ScenarioRejected(scenario.id() + ": landed on a different computer than the one reported");
                    // Every person, computer and printer the scenario touched must be the reporter's own.
                    List<String> touched = built.data().values().stream().filter(v -> v != null).toList();
                    if (!touched.isEmpty()) {
                        boolean people = db.count("select count(e) from Employee e where e.environmentId = :env and e.id in :t and e.id <> :me", "t", touched, "me",
                                employee.getId()) > 0;
                        boolean computers = db.list("select d.id from Device d where d.environmentId = :env and d.id in :t", String.class, "t", touched).stream()
                                .anyMatch(id -> !prep.own().deviceIds().contains(id));
                        boolean printers = db.list("select p.id from Printer p where p.environmentId = :env and p.id in :t", String.class, "t", touched).stream()
                                .anyMatch(id -> !prep.own().all().contains(id));
                        if (people || computers || printers) throw new ScenarioRejected(scenario.id() + ": touched resources that aren't the reporter's");
                    }
                    if (!ResolutionValidator.isSupportedCheck(st.resolutionCheck())) throw new ScenarioRejected(scenario.id() + ": unsupported resolution check");
                    db.flush();
                    if (validator.validateResolution(st.resolutionCheck()).ok()) throw new ScenarioRejected(scenario.id() + ": the fault did not take effect");
                    Ticket written = writeTicket(employee, actor, report, sessionId, new Link("SIMULATED_FAULT", st.resolutionCheck(), scenario.id(),
                            mapper.writeValueAsString(built.data()), scenario.tier(), null,
                            st.affectedDeviceId() != null ? st.affectedDeviceId() : report.affectedDeviceId(), st.affectedAssetId()));
                    note(written.getId(), "Automatically validated. The report matched a supported " + topic.label()
                            + " problem, and a simulated fault for it is now active on the requester's own " + (st.affectedDeviceId() != null ? "computer" : "account")
                            + ". Diagnose it with the usual tools; the ticket resolves automatically once the underlying issue is fixed.");
                    db.flush();
                    return written;
                });
                if (t != null) return t;
            } catch (ScenarioRejected rejected) {
                log.info("[portal intake] {}", rejected.getMessage());
            }
        }
        return null;
    }

    public record Tracking(String mode, String label) {
    }

    /** Plain-language status for the portal: how the ticket is being tracked. */
    public static Tracking trackingFor(Ticket t) {
        if (t.getResolutionCheck() != null && !t.getResolutionCheck().isEmpty() && !t.isAutoResolveSuspended())
            return new Tracking("AUTOMATIC", "IT can confirm the fix automatically — this ticket resolves as soon as the problem is fixed.");
        return new Tracking("MANUAL", "A technician is reviewing this and will document the resolution.");
    }
}
