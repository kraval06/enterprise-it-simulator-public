package io.mrta.simulator.mistakes;

import io.mrta.simulator.common.ids.Ids;
import io.mrta.simulator.common.org.Catalogs;
import io.mrta.simulator.common.tenancy.Db;
import io.mrta.simulator.common.tenancy.MutationSweep;
import io.mrta.simulator.common.text.LegacyFormat;
import io.mrta.simulator.domain.model.Asset;
import io.mrta.simulator.domain.model.Device;
import io.mrta.simulator.domain.model.DeviceDriver;
import io.mrta.simulator.domain.model.DeviceService;
import io.mrta.simulator.domain.model.Employee;
import io.mrta.simulator.domain.model.GroupPolicyObject;
import io.mrta.simulator.domain.model.OrganizationalUnit;
import io.mrta.simulator.domain.model.Printer;
import io.mrta.simulator.domain.model.SecurityGroup;
import io.mrta.simulator.domain.model.SimulationSession;
import io.mrta.simulator.domain.model.TechnicianMistake;
import io.mrta.simulator.domain.model.Ticket;
import io.mrta.simulator.scenarios.BuiltScenario;
import io.mrta.simulator.scenarios.ScenarioEngine;
import io.mrta.simulator.scenarios.ScenarioRejected;
import io.mrta.simulator.scenarios.ScenarioSupport;
import io.mrta.simulator.scenarios.ScenarioTicket;
import io.mrta.simulator.simaudit.AuditEvent;
import io.mrta.simulator.tickets.ResolutionValidator;
import io.mrta.simulator.tickets.SystemOperators;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Set;
import java.util.UUID;
import java.util.regex.Pattern;
import org.springframework.core.annotation.Order;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.transaction.support.TransactionTemplate;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * Port of mistakeService.ts: consequences of a technician's own actions, worked out from what the audit log says they
 * did and what is now actually true. A change is legitimate when it is connected to work in the queue; a change that
 * really harmed someone with no ticket about it becomes a TechnicianMistake and, where that person would notice, a
 * secondary ticket from them with its own validator. Runs after every state-changing request ({@link MutationSweep},
 * before the lifecycle sweep, as legacy withApiErrors) and on the heartbeat.
 */
@Service
@Order(10)
public class MistakeService implements MutationSweep {

    static final String SECONDARY_ID = "secondary_admin_error";
    static final String AUDIT_NOTE = "Find what changed in the Audit Log. There's no universal undo: reverse it with the same tool that made the change.";
    private static final Pattern INSTALLED_OR_UPDATED = Pattern.compile("installed|updated");
    private static final Pattern TO_VENDOR = Pattern.compile("-> PENDING_VENDOR$");
    private static final Pattern ADMIN = Pattern.compile("admin", Pattern.CASE_INSENSITIVE);

    private final Db db;
    private final ResolutionValidator validator;
    private final ScenarioEngine engine;
    private final ScenarioSupport support;
    private final SystemOperators systemOperators;
    private final Catalogs catalogs;
    private final ObjectMapper mapper;
    private final TransactionTemplate tx;

    public MistakeService(Db db, ResolutionValidator validator, ScenarioEngine engine, ScenarioSupport support, SystemOperators systemOperators, Catalogs catalogs,
            ObjectMapper mapper, PlatformTransactionManager txm) {
        this.tx = new TransactionTemplate(txm);
        this.db = db;
        this.validator = validator;
        this.engine = engine;
        this.support = support;
        this.systemOperators = systemOperators;
        this.catalogs = catalogs;
        this.mapper = mapper;
    }

    @Override
    public void afterMutation(UUID environmentId) {
        // Through the template: a self-call would bypass @Transactional, and RLS hides every row outside a transaction.
        tx.executeWithoutResult(s -> processAdminActions(Instant.now()));
    }

    // ── risk ──

    /** adminRisk.ts riskOf: anything not listed is read-only or routine. */
    public String riskOf(String action) {
        JsonNode r = catalogs.current().path("actionRisk").path(action);
        return r.isString() ? r.asString() : "LOW";
    }

    /** What the confirmation dialog says before a risky change (assessAction). Changes nothing; never names the ticket. */
    @Transactional(readOnly = true)
    public ObjectNode assessAction(String action, List<String> targetIds) {
        String risk = riskOf(action);
        ObjectNode out = mapper.createObjectNode();
        out.put("risk", risk);
        if ("LOW".equals(risk)) {
            out.putNull("warning");
            out.put("connected", true);
            return out;
        }
        SimulationSession session = activeSession();
        Set<String> working = session != null ? workingSet(session.getId(), Instant.now()) : Set.of();
        boolean connected = session == null || targetIds.stream().anyMatch(working::contains);
        String difficulty = session != null ? session.getDifficulty() : "MEDIUM";
        String warning;
        if ("EASY".equals(difficulty) && !connected)
            warning = "No open ticket mentions this target. Check you've got the right one: if this is a mistake, it can take someone out of service and raise a new ticket.";
        else if ("HARD".equals(difficulty)) warning = "This change takes effect immediately.";
        else warning = "This change affects a live user or system and takes effect immediately. Check the target before you continue.";
        out.put("warning", warning);
        out.put("connected", connected);
        return out;
    }

    // ── the sweep ──

    private SimulationSession activeSession() {
        return db.first("from SimulationSession s where s.environmentId = :env and s.status = 'ACTIVE' order by s.startedAt desc, s.id", SimulationSession.class)
                .orElse(null);
    }

    /**
     * Reads the audit log since the last pass. Each event is judged once; only successful technician (non-system)
     * actions in an active session count.
     */
    @Transactional
    public List<TechnicianMistake> processAdminActions(Instant at) {
        Instant now = at.truncatedTo(ChronoUnit.MILLIS);
        SimulationSession session = activeSession();
        if (session == null) return List.of();
        Instant since = session.getActionsAssessedAt() != null ? session.getActionsAssessedAt() : session.getStartedAt();
        List<AuditEvent> events = db.list("select e from AuditEvent e where e.environmentId = :env and e.timestamp > :since and e.timestamp <= :now and e.success = true"
                + " and exists (select 1 from SimOperator o where o.environmentId = :env and o.id = e.actorId and o.system = false) order by e.timestamp, e.id",
                AuditEvent.class, "since", since, "now", now);
        session.setActionsAssessedAt(now);
        List<TechnicianMistake> out = new ArrayList<>();
        Set<String> working = events.isEmpty() ? Set.of() : workingSet(session.getId(), since);
        for (AuditEvent ev : events) {
            Finding f = assess(ev, working);
            if (f == null) continue;
            if (db.count("select count(m) from TechnicianMistake m where m.environmentId = :env and m.auditEventId = :a", "a", ev.getId()) > 0) continue;
            String secondaryTicketId = f.ticket() != null && f.check() != null ? raiseSecondaryTicket(session, f, now) : null;
            out.add(db.persist(new TechnicianMistake(Db.env(), Ids.newId()).setSessionId(session.getId()).setActorId(ev.getActorId()).setActorName(ev.getActorName())
                    .setAuditEventId(ev.getId()).setKind(f.kind()).setRisk(riskFor(f.kind(), ev.getAction())).setSeverity(f.severity()).setDescription(f.description())
                    .setTargetType(f.targetType()).setTargetId(f.targetId()).setCheck(f.check()).setSecondaryTicketId(secondaryTicketId).setCreatedAt(ev.getTimestamp())
                    .setCorrectedAt(f.check() != null ? null : now).setDowntimeMs(f.downtimeMin() * 60_000)));
        }
        db.flush();
        reconcileMistakes(now, session.getId());
        return out;
    }

    /** A mistake is corrected when what it broke is true again, however that was done. */
    @Transactional
    public void reconcileMistakes(Instant now, String sessionId) {
        List<TechnicianMistake> open = sessionId == null
                ? db.list("from TechnicianMistake m where m.environmentId = :env and m.correctedAt is null and m.check_ is not null order by m.id", TechnicianMistake.class)
                : db.list("from TechnicianMistake m where m.environmentId = :env and m.correctedAt is null and m.check_ is not null and m.sessionId = :s order by m.id",
                        TechnicianMistake.class, "s", sessionId);
        for (TechnicianMistake m : open) {
            if (validator.validateResolution(m.getCheck()).ok())
                m.setCorrectedAt(now).setDowntimeMs((int) (now.toEpochMilli() - m.getCreatedAt().toEpochMilli()));
        }
    }

    private String riskFor(String kind, String action) {
        return "WRONG_DEVICE_RESTART".equals(kind) ? "MEDIUM" : riskOf(action);
    }

    /**
     * Everything open tickets are about: a change to these is presumed to be part of the work. A ticket resolved since
     * {@code since} still counts: the action being assessed may be the very fix that resolved it.
     */
    Set<String> workingSet(String sessionId, Instant since) {
        List<Ticket> tickets = db.list("from Ticket t where t.environmentId = :env and t.sessionId = :s and t.archived = false order by t.id", Ticket.class, "s", sessionId);
        Set<String> ids = new HashSet<>();
        for (Ticket t : tickets) {
            boolean done = "CLOSED".equals(t.getStatus()) || "RESOLVED".equals(t.getStatus());
            if (done && !(t.getResolvedAt() != null && !t.getResolvedAt().isBefore(since))) continue;
            ids.add(t.getRequestingEmployeeId());
            if (t.getAffectedDeviceId() != null) ids.add(t.getAffectedDeviceId());
            if (t.getAffectedAssetId() != null) ids.add(t.getAffectedAssetId());
            if (t.getResolutionCheck() != null && !t.getResolutionCheck().isEmpty())
                for (ResolutionValidator.Part c : ResolutionValidator.splitCheck(t.getResolutionCheck())) ids.addAll(c.args());
            if (t.getScenarioDataJson() != null && !t.getScenarioDataJson().isEmpty()) {
                try {
                    mapper.readTree(t.getScenarioDataJson()).properties().forEach(e -> ids.add(jsString(e.getValue())));
                } catch (RuntimeException malformed) {
                    // malformed metadata is repaired by the integrity audit
                }
            }
        }
        return ids;
    }

    /** JavaScript String(value) for a parsed JSON value. */
    private static String jsString(JsonNode v) {
        if (v.isString()) return v.asString();
        if (v.isNumber()) return LegacyFormat.jsNumber(v.asDouble());
        if (v.isNull()) return "null";
        if (v.isArray()) {
            List<String> parts = new ArrayList<>();
            v.forEach(x -> parts.add(x.isNull() ? "" : jsString(x)));
            return String.join(",", parts);
        }
        if (v.isObject()) return "[object Object]";
        return v.toString();
    }

    // ── findings ──

    record TicketSpec(String employeeId, String deviceId, String shortDescription, String voice, String category, String subcategory, String priority,
            ObjectNode guide, ObjectNode view) {
    }

    record Finding(String kind, String severity, String description, String targetType, String targetId, String check, TicketSpec ticket, int downtimeMin) {

        Finding(String kind, String severity, String description, String targetType, String targetId, String check, TicketSpec ticket) {
            this(kind, severity, description, targetType, targetId, check, ticket, 0);
        }
    }

    private static final String[] RDP = {"remote-desktop", "Remote Desktop Connection"};
    private static final String[] ADUC = {"active-directory", "Active Directory Users and Computers"};
    private static final String[] ITAM = {"asset-management", "IT Asset Management"};

    /** A ScenarioGuide without "affected" (added when the ticket is raised), in legacy key order. */
    private ObjectNode guide(String direction, String rootCause, String[] tool, List<String> diagnosis, List<String> fix, List<String> powershell, List<String> verify) {
        ObjectNode g = mapper.createObjectNode();
        g.put("direction", direction);
        g.put("rootCause", rootCause);
        g.putObject("tool").put("appId", tool[0]).put("name", tool[1]);
        diagnosis.forEach(g.putArray("diagnosis")::add);
        fix.forEach(g.putArray("fix")::add);
        powershell.forEach(g.putArray("powershell")::add);
        verify.forEach(g.putArray("verify")::add);
        g.put("note", AUDIT_NOTE);
        return g;
    }

    /** A ScenarioView; {@code error} is omitted when null. */
    private ObjectNode view(String now, String fixedLine, String retryAction, String error) {
        ObjectNode v = mapper.createObjectNode();
        v.put("now", now);
        v.put("fixedLine", fixedLine);
        v.put("retryAction", retryAction);
        if (error != null) v.put("error", error);
        v.putNull("app");
        return v;
    }

    private static String people(Employee e) {
        return e.getDisplayName() + " (" + e.getUsername() + ")";
    }

    private static String str(Object v) {
        return v == null ? "undefined" : v.toString();
    }

    private Employee primaryUser(String deviceId) {
        Device d = db.find(Device.class, deviceId);
        return d == null || d.getAssignedEmployeeId() == null ? null : db.find(Employee.class, d.getAssignedEmployeeId());
    }

    private String hostname(String deviceId) {
        Device d = db.find(Device.class, deviceId);
        return d == null ? null : d.getHostname();
    }

    private boolean isMember(String employeeId, String groupId) {
        return db.count("select count(m) from GroupMembership m where m.environmentId = :env and m.employeeId = :e and m.groupId = :g", "e", employeeId, "g", groupId) > 0;
    }

    private boolean passes(String check) {
        return validator.validateResolution(check).ok();
    }

    /** The rule for one audit event: null when it did no harm. */
    Finding assess(AuditEvent ev, Set<String> working) {
        String id = ev.getTargetId();
        if (id == null || id.isEmpty()) return null;
        String related = ev.getRelatedId() != null ? ev.getRelatedId() : "";
        java.util.function.Predicate<String[]> known = xs -> {
            for (String x : xs) if (x != null && !x.isEmpty() && working.contains(x)) return true;
            return false;
        };
        switch (ev.getAction()) {
            case "DISABLE_AD_ACCOUNT": {
                if (known.test(new String[] {id})) return null;
                Employee e = db.find(Employee.class, id);
                if (e == null || e.isAdEnabled() || !"ACTIVE".equals(e.getEmploymentStatus())) return null;
                return new Finding("WRONG_ACCOUNT_DISABLED", "SERIOUS", "Disabled " + people(e) + ", an active employee with no related ticket.", "Employee", id,
                        "account_unlocked:" + id,
                        new TicketSpec(id, null, "I got locked out of everything out of nowhere", "It says my account has been disabled. I'm still employed here, right?",
                                "Account Management", "Disabled Account", "P2",
                                guide("This started right after an admin action. Check the Audit Log for this person.", e.getDisplayName() + "'s account was disabled by mistake.",
                                        ADUC, List.of("ADUC shows " + e.getDisplayName() + " disabled.", "The Audit Log shows DISABLE_AD_ACCOUNT by " + ev.getActorName() + "."),
                                        List.of("Enable " + e.getDisplayName() + "'s account in ADUC."), List.of("Enable-ADAccount " + e.getUsername()),
                                        List.of("ADUC shows the account enabled.")),
                                view("it still says my account's disabled", "I'm back in, thanks.", "tried signing in",
                                        "Your account has been disabled. Please see your system administrator.")));
            }
            case "RESET_PASSWORD": {
                if (known.test(new String[] {id})) return null;
                Employee e = db.find(Employee.class, id);
                if (e == null) return null;
                return new Finding("WRONG_PASSWORD_RESET", "RECOVERABLE", "Reset the password of " + people(e) + ", who didn't ask for it and has no ticket.", "Employee", id,
                        "password_reset:" + id + ":" + (ev.getTimestamp().toEpochMilli() + 1),
                        new TicketSpec(id, null, "My password stopped working", "My password stopped working this morning, and I didn't change it.", "Account Management",
                                "Password", null,
                                guide("The password changed with nobody asking. The Audit Log says who and when.", e.getDisplayName() + "'s password was reset by mistake.", ADUC,
                                        List.of("The Audit Log shows RESET_PASSWORD by " + ev.getActorName() + " with no ticket."),
                                        List.of("Reset " + e.getDisplayName() + "'s password again and give them the temporary one directly."), List.of(),
                                        List.of("ADUC shows a new password date.")),
                                view("my password still doesn't work", "The new password works.", "tried signing in", "The user name or password is incorrect.")));
            }
            case "REMOVE_GROUP_MEMBER": {
                if (known.test(new String[] {related, id})) return null;
                Employee e = db.find(Employee.class, related);
                SecurityGroup g = db.find(SecurityGroup.class, id);
                if (e == null || g == null) return null;
                if (isMember(e.getId(), g.getId())) return null;
                return new Finding("REQUIRED_GROUP_REMOVED", "RECOVERABLE", "Removed " + people(e) + " from " + g.getName() + " without a ticket asking for it.", "Employee",
                        e.getId(), "group_member:" + e.getId() + ":" + g.getId(),
                        new TicketSpec(e.getId(), null, "I suddenly don't have access to things", "It says I don't have permission for things I used yesterday.",
                                "Account Management", "Group Membership", null,
                                guide("Access vanished for one person. Compare group membership and the Audit Log.", e.getDisplayName() + " was removed from " + g.getName() + ".",
                                        ADUC, List.of("The Audit Log shows REMOVE_GROUP_MEMBER: " + e.getDisplayName() + " from " + g.getName() + "."),
                                        List.of("Add " + e.getDisplayName() + " back to " + g.getName() + "."),
                                        List.of("Add-ADGroupMember -Identity \"" + g.getName() + "\" -Members " + e.getUsername()),
                                        List.of(e.getDisplayName() + " is in " + g.getName() + ".")),
                                view("it still says I don't have permission", "I can get in again.", "tried again", "You don't have permission to access this resource.")));
            }
            case "ADD_GROUP_MEMBER": {
                if (known.test(new String[] {related, id})) return null;
                Employee e = db.find(Employee.class, related);
                SecurityGroup g = db.find(SecurityGroup.class, id);
                if (e == null || g == null) return null;
                if (!isMember(e.getId(), g.getId())) return null;
                // Too much access doesn't hurt the employee, so nobody complains: it's a finding, not a ticket.
                return new Finding("UNNECESSARY_ACCESS", ADMIN.matcher(g.getName()).find() ? "SERIOUS" : "RECOVERABLE",
                        "Added " + people(e) + " to " + g.getName() + " with no ticket asking for it.", "Employee", e.getId(),
                        "not_group_member:" + e.getId() + ":" + g.getId(), null);
            }
            case "DEVICE_APP_DEPLOY": {
                if (known.test(new String[] {id}) || !ev.isSuccess()) return null;
                String host = hostname(id);
                if (host == null || related.isEmpty()) return null;
                return new Finding("WRONG_DEVICE_DEPLOYMENT", "MINOR", "Deployed " + related + " to " + host + " with no ticket asking for it.", "Device", id,
                        "software_removed:" + id + ":" + related, null);
            }
            case "DEVICE_DRIVER_CHANGE": {
                DeviceDriver row = related.isEmpty() ? null : db.find(DeviceDriver.class, related);
                if (row == null) return null;
                if (known.test(new String[] {id, related})) {
                    // Even on the right ticket, installing a bad driver is still a mistake: but the existing ticket covers it.
                    var health = validator.validateResolution("driver_ok:" + row.getId());
                    if (health.ok() || !INSTALLED_OR_UPDATED.matcher(ev.getDetails() != null ? ev.getDetails() : "").find()) return null;
                    return new Finding("BAD_DRIVER_INSTALLED", "RECOVERABLE", "Installed a driver that doesn't work on " + row.getFriendlyName() + ". " + health.reason(),
                            "Device", id, "driver_ok:" + row.getId(), null);
                }
                var health = validator.validateResolution("driver_ok:" + row.getId());
                if (health.ok()) return null;
                Employee e = primaryUser(id);
                String host = str(hostname(id));
                if (e == null) return null;
                boolean net = "Net".equals(row.getDeviceClass());
                return new Finding("BAD_DRIVER_INSTALLED", "SERIOUS", "A driver change on " + host + " broke " + row.getFriendlyName() + ". " + health.reason(), "Device", id,
                        "driver_ok:" + row.getId(),
                        new TicketSpec(e.getId(), id, (net ? "My network" : row.getFriendlyName()) + " stopped working out of nowhere",
                                (net ? "My network" : "It") + " stopped working a few minutes ago. I didn't do anything.", "Drivers", row.getDeviceClass(), net ? "P2" : "P3",
                                guide("It broke right after a driver change. Check the Audit Log, then Device Manager.",
                                        row.getFriendlyName() + " on " + host + " is on a driver that doesn't work.", RDP,
                                        List.of("The Audit Log shows DEVICE_DRIVER_CHANGE on " + host + ".",
                                                "Device Manager > " + row.getFriendlyName() + " > Properties shows the problem code.",
                                                net ? "If it's offline, use the out-of-band console." : "Connect with Remote Desktop."),
                                        List.of("Device Manager > " + row.getFriendlyName() + " > Roll Back Driver, or use the action that reverses what was done."), List.of(),
                                        List.of(row.getFriendlyName() + " shows working.")),
                                view("it's still not working", "It's working again.", "tried it again", null)));
            }
            case "DEVICE_NETWORK_ADAPTER": {
                if (known.test(new String[] {id})) return null;
                Device device = db.find(Device.class, id);
                if (device == null || "ONLINE".equals(device.getOnlineStatus())) return null;
                Employee e = primaryUser(id);
                if (e == null) return null;
                return new Finding("ADAPTER_DISABLED", "SERIOUS", "Disabled the network adapters on " + device.getHostname() + ", taking it offline.", "Device", id,
                        "device_online:" + id,
                        new TicketSpec(e.getId(), id, "My computer just dropped off the network", "I was in the middle of something and it just lost the network.", "Network",
                                "Adapter", "P2",
                                guide("It went offline after an admin change. Remote Desktop can't reach it now.", "The adapters on " + device.getHostname() + " were disabled.",
                                        RDP, List.of("Connect with the out-of-band console.", "Network Connections shows the adapters disabled."), List.of("Enable the adapters."),
                                        List.of(), List.of(device.getHostname() + " is online.")),
                                view("there's still no network", "I'm back on the network.", "checked the connection", null)));
            }
            case "DEVICE_SERVICE_CHANGE": {
                if (known.test(new String[] {id}) || related.isEmpty()) return null;
                DeviceService svc = support.service(id, related);
                if (svc == null || "Running".equals(svc.getStatus())) return null;
                Employee e = primaryUser(id);
                if (e == null) return null;
                String host = hostname(id);
                return new Finding("SERVICE_STOPPED", "RECOVERABLE", "Stopped " + related + " on " + host + " with no ticket asking for it.", "Device", id,
                        "service_running:" + id + ":" + related,
                        new TicketSpec(e.getId(), id, "Something on my computer stopped working just now", "Something stopped working a moment ago. I didn't touch anything.",
                                "Windows", "Windows Service", null,
                                guide("It changed just now, from outside. Check the Audit Log for this computer.", related + " on " + host + " was stopped.", RDP,
                                        List.of("The Audit Log shows DEVICE_SERVICE_CHANGE: " + related + ".", "Services on " + host + " shows " + related + " stopped."),
                                        List.of("Start " + related + "."), List.of("Connect-Computer " + host, "Start-Service " + related),
                                        List.of(related + " shows Running.")),
                                view("it still isn't working", "It's working again.", "tried it again", null)));
            }
            case "DEVICE_RESTART": {
                if (known.test(new String[] {id})) return null;
                String host = hostname(id);
                if (host == null) return null;
                return new Finding("WRONG_DEVICE_RESTART", "MINOR", "Restarted " + host + " with no ticket on it. Its user was interrupted.", "Device", id, null, null, 4);
            }
            case "DEVICE_PRINTER_REMOVE": {
                if (known.test(new String[] {id, related})) return null;
                Printer printer = related.isEmpty() ? null : db.find(Printer.class, related);
                Employee e = primaryUser(id);
                if (printer == null || e == null) return null;
                String check = "printer_connected:" + id + ":" + related;
                if (passes(check)) return null;
                String host = str(hostname(id));
                return new Finding("PRINTER_REMOVED", "RECOVERABLE", "Removed " + printer.getName() + " from " + host + " with no ticket asking for it.", "Device", id, check,
                        new TicketSpec(e.getId(), id, "My usual printer disappeared", printer.getName() + " was in my list this morning, and now it's gone.", "Printing",
                                "Client", null,
                                guide("It was removed from this computer. Check the Audit Log.", printer.getName() + " was removed from " + host + ".", RDP,
                                        List.of("The Audit Log shows DEVICE_PRINTER_REMOVE on " + host + "."),
                                        List.of("Settings > Printers & scanners: add " + printer.getName() + "."), List.of(), List.of(printer.getName() + " is listed.")),
                                view("the printer still isn't in my list", "It's back in my list.", "looked in the print dialog", null)));
            }
            case "DEVICE_DNS_CHANGE": {
                if (known.test(new String[] {id})) return null;
                String check = "dns_correct:" + id;
                if (passes(check)) return null;
                Employee e = primaryUser(id);
                String host = str(hostname(id));
                if (e == null) return null;
                return new Finding("DNS_CHANGED", "RECOVERABLE", "Changed the DNS servers on " + host + " with no ticket asking for it.", "Device", id, check,
                        new TicketSpec(e.getId(), id, "Websites and drives just stopped working", "Things stopped opening a moment ago, and everyone else is fine.", "Network",
                                "DNS", null,
                                guide("It only hit this computer, just now. Check the Audit Log, then its DNS settings.", "The DNS servers on " + host + " were changed.", RDP,
                                        List.of("ipconfig /all on " + host + " shows the wrong DNS servers."), List.of("Set DNS back to automatic (10.10.1.10, 10.10.1.11)."),
                                        List.of(), List.of("nslookup " + support.org().srv("FS01") + " works.")),
                                view("things still won't open", "Everything's opening again.", "tried again", null)));
            }
            case "LINK_GPO": {
                if (known.test(new String[] {id, related})) return null;
                String check = "gpo_not_linked:" + id + ":" + related;
                if (passes(check)) return null;
                GroupPolicyObject gpo = db.find(GroupPolicyObject.class, id);
                OrganizationalUnit ou = related.isEmpty() ? null : db.find(OrganizationalUnit.class, related);
                if (gpo == null || ou == null) return null;
                Employee member = db.first("from Employee e where e.environmentId = :env and e.organizationalUnitId = :ou and e.employmentStatus = 'ACTIVE' and e.adEnabled = true"
                        + " order by e.username", Employee.class, "ou", ou.getId()).orElse(null);
                return new Finding("WRONG_GPO_LINK", "SERIOUS", "Linked \"" + gpo.getName() + "\" to " + ou.getPath() + " with no ticket asking for it.", "GroupPolicyObject", id,
                        check,
                        member == null ? null
                                : new TicketSpec(member.getId(), null, "My desktop's suddenly locked down", "Things I normally use are blocked, and my teammates say the same.",
                                        "Group Policy", "Security Filtering", null,
                                        guide("A whole OU changed at once. What policy changed?", "\"" + gpo.getName() + "\" was linked to " + ou.getPath() + ".", ADUC,
                                                List.of("The Audit Log shows LINK_GPO for \"" + gpo.getName() + "\"."),
                                                List.of("Unlink \"" + gpo.getName() + "\" from " + ou.getPath() + "."), List.of(), List.of("The link is gone.")),
                                        view("it's still locked down", "It's back to normal.", "tried again", null)));
            }
            case "ASSET_TRANSFER": {
                if (known.test(new String[] {id, related}) || related.isEmpty()) return null;
                String check = "asset_holder:" + id + ":" + related;
                if (passes(check)) return null;
                Asset asset = db.find(Asset.class, id);
                Employee e = db.find(Employee.class, related);
                if (asset == null || e == null) return null;
                return new Finding("WRONG_ASSET_REASSIGN", "RECOVERABLE", "Reassigned " + asset.getAssetTag() + " away from " + people(e) + " with no ticket asking for it.",
                        "Asset", id, check,
                        new TicketSpec(e.getId(), null, "The asset system says my laptop isn't mine",
                                "I got an email saying " + asset.getAssetTag() + " was transferred. It's still on my desk.", "Hardware", "Asset Record", null,
                                guide("The asset record changed. Check the asset's history.", asset.getAssetTag() + " was reassigned by mistake.", ITAM,
                                        List.of("The asset's history shows the transfer."), List.of("Transfer " + asset.getAssetTag() + " back to " + e.getDisplayName() + "."),
                                        List.of(), List.of("The asset shows the right person.")),
                                view("the record's still wrong", "The record looks right now.", "checked the email", null)));
            }
            case "TICKET_STATUS_CHANGE": {
                if (!TO_VENDOR.matcher(ev.getDetails() != null ? ev.getDetails() : "").find()) return null;
                Ticket t = db.find(Ticket.class, id);
                if (t == null || t.getResolutionCheck() == null || t.getResolutionCheck().isEmpty() || !"PENDING_VENDOR".equals(t.getStatus())) return null;
                return new Finding("UNNEEDED_ESCALATION", "MINOR", "Parked " + t.getNumber() + " with a vendor, though it can be fixed in-house.", "Ticket", id,
                        "ticket_not_escalated:" + id, null);
            }
            default:
                return null;
        }
    }

    /** A secondary ticket, unless one for this same problem is already open. */
    private String raiseSecondaryTicket(SimulationSession session, Finding f, Instant now) {
        TicketSpec spec = f.ticket();
        if (engine.excludedRequesterIds(session.getId()).contains(spec.employeeId())) return null;
        String check = f.check();
        // Prisma `contains` on SQLite: LIKE, ASCII case-insensitive.
        String duplicate = db.first("select t.id from Ticket t where t.environmentId = :env and locate(lower(:c), lower(t.resolutionCheck)) > 0 and t.archived = false"
                + " and t.status not in ('RESOLVED', 'CLOSED') order by t.id", String.class, "c", check).orElse(null);
        if (duplicate != null) return duplicate;
        JsonNode def = null;
        for (JsonNode s : catalogs.current().path("scenarios")) if (SECONDARY_ID.equals(s.path("id").asString())) def = s;
        var system = systemOperators.system();
        Employee e = db.require(Employee.class, spec.employeeId(), "Employee");
        ObjectNode guide = spec.guide().deepCopy();
        ArrayNode affected = guide.putArray("affected");
        affected.addObject().put("label", "Requester").put("value", people(e));
        LinkedHashMap<String, String> data = BuiltScenario.data("employeeId", e.getId(), "name", e.getDisplayName());
        if (spec.deviceId() != null) data.put("deviceId", spec.deviceId());
        data.put("guideJson", mapper.writeValueAsString(guide));
        data.put("viewJson", mapper.writeValueAsString(spec.view()));
        ScenarioTicket ticket = new ScenarioTicket("INC", spec.shortDescription(), e.getDisplayName() + " (" + e.getUsername() + ") reports: " + spec.voice(), spec.category(),
                spec.subcategory(), spec.priority() != null ? spec.priority() : "P3", "Medium", "Medium", e.getId(), spec.deviceId(), null, "PHONE", spec.voice(), null, check);
        try {
            return engine.writeScenarioTicket(new BuiltScenario(data, ticket), SECONDARY_ID, def.path("title").asString(), "INTERMEDIATE", system, session.getId(), null, now)
                    .getId();
        } catch (ScenarioRejected rejected) {
            return null;
        }
    }
}
