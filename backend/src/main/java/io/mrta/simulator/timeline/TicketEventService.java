package io.mrta.simulator.timeline;

import io.mrta.simulator.automation.AutomationStatusService;
import io.mrta.simulator.common.json.JsonConfig;
import io.mrta.simulator.common.tenancy.Db;
import io.mrta.simulator.common.tenancy.MutationSweep;
import io.mrta.simulator.domain.model.AutomationRun;
import io.mrta.simulator.domain.model.Device;
import io.mrta.simulator.domain.model.Employee;
import io.mrta.simulator.domain.model.Printer;
import io.mrta.simulator.domain.model.Ticket;
import io.mrta.simulator.domain.model.TicketActivity;
import io.mrta.simulator.domain.model.TicketComment;
import io.mrta.simulator.domain.model.TicketEvent;
import io.mrta.simulator.organization.OrganizationService;
import io.mrta.simulator.simaudit.AuditEvent;
import io.mrta.simulator.simidentity.SimOperator;
import io.mrta.simulator.tickets.SystemOperators;
import io.mrta.simulator.tickets.TicketResolutionService;
import java.time.Instant;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.locks.ReentrantLock;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.springframework.core.annotation.Order;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;
import tools.jackson.databind.ObjectMapper;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * Port of ticketEventService.ts: the persistent troubleshooting timeline of a ticket (TicketEvent). Events come from the
 * automation executor and from projection of what already happened (activity, customer-visible technician comments,
 * audit events on the ticket's own resources). Every event has a dedupeKey, so projection can rerun freely.
 * Employee-facing text comes from a fixed vocabulary; raw audit details only go to the technician-facing detail.
 */
@Service
@Order(30)
public class TicketEventService implements MutationSweep {

    public static final Map<String, String> EVENT_CATEGORY_LABELS = Map.ofEntries(Map.entry("TICKET_CREATED", "Ticket Created"),
            Map.entry("TICKET_ASSIGNED", "Ticket Assigned"), Map.entry("INVESTIGATION_STARTED", "Investigation Started"),
            Map.entry("DIAGNOSTIC_PERFORMED", "Diagnostic Performed"), Map.entry("ISSUE_IDENTIFIED", "Issue Identified"),
            Map.entry("CORRECTIVE_ACTION_STARTED", "Corrective Action Started"), Map.entry("CORRECTIVE_ACTION_COMPLETED", "Corrective Action Completed"),
            Map.entry("VERIFICATION_STARTED", "Verification Started"), Map.entry("VERIFICATION_PASSED", "Verification Passed"),
            Map.entry("VERIFICATION_FAILED", "Verification Failed"), Map.entry("TECHNICIAN_NOTE", "Technician Note Added"), Map.entry("TICKET_RESOLVED", "Ticket Resolved"),
            Map.entry("TICKET_CLOSED", "Ticket Closed"), Map.entry("TICKET_REOPENED", "Ticket Reopened"), Map.entry("AUTOMATION_STOPPED", "Automation Stopped"),
            Map.entry("STATUS_CHANGED", "Status Changed"));

    public static final Map<String, String> STATUS_LABELS = Map.of("NEW", "Open", "ASSIGNED", "Assigned", "REOPENED", "Reopened", "IN_PROGRESS", "In Progress", "RESOLVED",
            "Resolved", "PENDING_USER", "Pending User", "PENDING_APPROVAL", "Pending Approval", "PENDING_VENDOR", "Pending Vendor", "CLOSED", "Closed");

    public static final Map<String, String> STAGE_LABELS = Map.of("WAITING", "Waiting for Technician", "INVESTIGATING", "Investigating", "DIAGNOSING", "Diagnosing",
            "APPLYING_FIX", "Applying Fix", "VERIFYING", "Verifying Resolution", "RESOLVED", "Resolved", "CLOSED", "Closed");

    static final Set<String> SYSTEM_ACTORS = Set.of("Resolution Monitor", "Resolution Monitor (automatic validation)", "Portal Intake", "System Monitoring", "System");
    static final long LOOKBACK_MS = 15_000;
    static final long FIRST_RUN_WINDOW_MS = 10 * 60_000;

    /** Audit actions that are about tickets, sessions or the app itself — never troubleshooting. */
    public static final Pattern NOT_TROUBLESHOOTING = Pattern.compile("^(TICKET_|CREATE_TICKET|PORTAL_|HINT_|SIMULATION_|TRAINING_|KB_|LINK_KB|UNLINK_KB|CREATE_KB|"
            + "UPDATE_KB|DELETE_KB|CONVERT_TICKET|SCENARIO_|ARCHIVED|LICENSE_CAPACITY|PERMISSION_DENIED|OPERATOR_|CREATE_OPERATOR|DELETE_OPERATOR|CHANGE_OPERATOR|"
            + "RESERVE_COMPUTER|RELEASE_COMPUTER|MAJOR_INCIDENT_|EMPLOYEE_REPLIED|EMPLOYEE_ACTION|CREATE_PORTAL|DELETE_PORTAL|RESET_PORTAL|PROVISION_STAFF|STATUS_CHANGED|"
            + "UNASSIGNED|CREATED|ACCESS_REQUEST_|MONITOR_)");

    static final Map<String, String> SERVICE_NAMES = Map.ofEntries(Map.entry("Spooler", "printing service (Print Spooler)"),
            Map.entry("wuauserv", "Windows Update service"), Map.entry("Dnscache", "DNS Client service"), Map.entry("Dhcp", "DHCP Client service"),
            Map.entry("WinDefend", "Microsoft Defender Antivirus service"), Map.entry("MpsSvc", "Windows Firewall service"),
            Map.entry("WlanSvc", "Wi-Fi service (WLAN AutoConfig)"), Map.entry("LanmanWorkstation", "network drive service (Workstation)"),
            Map.entry("AudioSrv", "Windows Audio service"), Map.entry("BITS", "Background Intelligent Transfer service"), Map.entry("bthserv", "Bluetooth Support service"));

    /** One event to write (legacy EventInput). Nullable fields take the legacy defaults. */
    public record EventInput(String ticketId, Instant at, String category, String description, String detail, String actorType, String actorName, String onBehalfOf,
            String resource, String outcome, String diagnostic, String visibility, String source, String dedupeKey) {
    }

    /** Projected shape of an activity row (legacy eventFromActivity result). */
    public record Projected(Instant at, String actorType, String actorName, String detail, String category, String description, String outcome, String visibility) {
    }

    private final Db db;
    private final TransactionTemplate tx;
    private final OrganizationService organizations;
    private final TicketResolutionService resolution;
    private final AutomationStatusService automation;
    private final ObjectMapper mapper;
    private final Map<UUID, Long> cursors = new ConcurrentHashMap<>();
    private final Map<UUID, ReentrantLock> locks = new ConcurrentHashMap<>();

    public TicketEventService(Db db, PlatformTransactionManager txm, OrganizationService organizations, TicketResolutionService resolution,
            AutomationStatusService automation, ObjectMapper mapper) {
        this.db = db;
        this.tx = new TransactionTemplate(txm);
        this.organizations = organizations;
        this.resolution = resolution;
        this.automation = automation;
        this.mapper = mapper;
    }

    // ── writing ──

    /** Writes an event once (by dedupeKey); false if it already existed. Call inside a transaction. */
    public boolean recordEvent(EventInput e) {
        int n = db.em().createNativeQuery("INSERT INTO ticket_event (environment_id, ticket_id, at, category, description, detail, actor_type, actor_name, on_behalf_of,"
                + " resource, outcome, diagnostic, visibility, source, dedupe_key) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)"
                + " ON CONFLICT (environment_id, dedupe_key) DO NOTHING")
                .setParameter(1, Db.env()).setParameter(2, e.ticketId()).setParameter(3, e.at() != null ? e.at() : Instant.now()).setParameter(4, e.category())
                .setParameter(5, e.description()).setParameter(6, e.detail()).setParameter(7, e.actorType()).setParameter(8, e.actorName()).setParameter(9, e.onBehalfOf())
                .setParameter(10, e.resource()).setParameter(11, e.outcome() != null ? e.outcome() : "INFO").setParameter(12, e.diagnostic())
                .setParameter(13, e.visibility() != null ? e.visibility() : "CUSTOMER").setParameter(14, e.source()).setParameter(15, e.dedupeKey()).executeUpdate();
        return n == 1;
    }

    // ── projection ──

    @Override
    public void afterMutation(UUID environmentId) {
        projectTicketEvents();
    }

    /**
     * Projects new activity, comments and audit events onto ticket timelines. Serialized per environment.
     * A ReentrantLock, not synchronized: on Java 21 a virtual thread that blocks inside synchronized (here: waiting for a
     * transaction slot, then JDBC) pins its carrier, and a few pinned waiters stall every request (ConcurrentTraineesIT).
     */
    public int projectTicketEvents() {
        UUID env = Db.env();
        ReentrantLock lock = locks.computeIfAbsent(env, k -> new ReentrantLock());
        lock.lock();
        try {
            long started = System.currentTimeMillis();
            Instant since = Instant.ofEpochMilli(cursors.getOrDefault(env, started - FIRST_RUN_WINDOW_MS) - LOOKBACK_MS);
            Integer written = tx.execute(x -> projectActivities(since) + projectComments(since) + projectAudits(since));
            cursors.put(env, started);
            return written == null ? 0 : written;
        } finally {
            lock.unlock();
        }
    }

    private String serviceDeskName() {
        return organizations.load().serviceDeskName();
    }

    static String actorTypeOf(String name, String requesterName) {
        if (SystemOperators.AUTOMATION_NAME.equals(name)) return "AUTOMATION";
        if (SYSTEM_ACTORS.contains(name)) return "SYSTEM";
        if (name.equals(requesterName)) return "EMPLOYEE";
        return "TECHNICIAN";
    }

    public static String statusLabel(String s) {
        String l = STATUS_LABELS.get(s);
        return l != null ? l : s.replace("_", " ").toLowerCase(Locale.ROOT);
    }

    private static final Pattern ASSIGNED_TO = Pattern.compile("^Assigned to (.+)$");
    private static final Pattern STATUS_TO = Pattern.compile("->\\s*([A-Z_]+)");

    /** TicketActivity → timeline entry; null for activity that isn't timeline material. */
    public Projected eventFromActivity(TicketActivity a, String requesterName) {
        String actorType = actorTypeOf(a.getActor(), requesterName);
        String actor = a.getActor();
        String details = a.getDetails();
        String desk = serviceDeskName();
        String who = switch (actorType) {
            case "TECHNICIAN" -> actor;
            case "SYSTEM" -> desk;
            case "EMPLOYEE" -> "You";
            default -> actor;
        };
        Instant at = a.getTimestamp();
        java.util.function.BiFunction<String, String[], Projected> p = (type, cd) -> new Projected(at, type, actor, details, cd[0], cd[1], cd[2], null);
        switch (a.getAction()) {
            case "CREATED":
                return p.apply(actorType, new String[] {"TICKET_CREATED", "Your ticket was received by the " + desk + ".", "SUCCESS"});
            case "ASSIGNED": {
                Matcher m = details == null ? null : ASSIGNED_TO.matcher(details);
                String to = m != null && m.find() ? m.group(1) : null;
                return to != null ? p.apply(actorType, new String[] {"TICKET_ASSIGNED", to + " was assigned to your ticket.", "INFO"})
                        : p.apply(actorType, new String[] {"TICKET_ASSIGNED", "Your ticket went back to the " + desk + " queue for the next available technician.", "INFO"});
            }
            case "STATUS_CHANGED": {
                Matcher m = details == null ? null : STATUS_TO.matcher(details);
                String to = m != null && m.find() ? m.group(1) : null;
                if ("IN_PROGRESS".equals(to)) return p.apply(actorType, new String[] {"INVESTIGATION_STARTED", who + " started working on your ticket.", "IN_PROGRESS"});
                if ("RESOLVED".equals(to)) return p.apply(actorType, new String[] {"TICKET_RESOLVED", who + " resolved your ticket.", "SUCCESS"});
                if ("CLOSED".equals(to)) return p.apply(actorType, new String[] {"TICKET_CLOSED", who + " closed your ticket.", "SUCCESS"});
                if ("REOPENED".equals(to)) return p.apply(actorType, new String[] {"TICKET_REOPENED", who + " reopened your ticket.", "INFO"});
                if ("PENDING_USER".equals(to)) {
                    return p.apply(actorType, new String[] {"STATUS_CHANGED", "The technician needs information from you — see the conversation below.", "INFO"});
                }
                if (to != null) return p.apply(actorType, new String[] {"STATUS_CHANGED", "Ticket status changed to " + statusLabel(to) + ".", "INFO"});
                if (details != null && details.contains("In Progress")) {
                    return p.apply(actorType, new String[] {"STATUS_CHANGED", "Your reply moved the ticket back to In Progress.", "INFO"});
                }
                return null;
            }
            case "RESOLUTION_VERIFIED":
                return p.apply(actorType, new String[] {"VERIFICATION_PASSED", "IT's automated checks confirmed the fix.", "SUCCESS"});
            case "AUTO_RESOLVED":
                return p.apply("SYSTEM", new String[] {"TICKET_RESOLVED",
                        "Your issue has been resolved — IT's automated checks confirmed the fix. The ticket closes in 60 seconds if the fix holds.", "SUCCESS"});
            case "AUTO_REOPENED":
                return p.apply("SYSTEM", new String[] {"TICKET_REOPENED", "The problem came back before the ticket closed, so it was reopened.", "FAILED"});
            case "AUTO_CLOSED":
                return p.apply("SYSTEM", new String[] {"TICKET_CLOSED", "Your ticket was closed — the fix held.", "SUCCESS"});
            case "REOPENED_BY_REQUESTER":
                return p.apply("EMPLOYEE", new String[] {"TICKET_REOPENED", "You reopened the ticket because the problem isn't fixed.", "INFO"});
            case "ACCESS_REQUEST_SUBMITTED":
                return p.apply("EMPLOYEE", new String[] {"STATUS_CHANGED", "You submitted a shared drive access request.", "SUCCESS"});
            case "AWAITING_APPROVAL":
                return p.apply("SYSTEM", new String[] {"STATUS_CHANGED", "Your request is waiting for approval from the shared drive's owner.", "IN_PROGRESS"});
            case "AWAITING_ADMIN_REVIEW":
                return p.apply("SYSTEM", new String[] {"STATUS_CHANGED", "Your request is waiting for review by IT administrators.", "IN_PROGRESS"});
            case "ACCESS_REQUEST_APPROVED":
                return p.apply(actorType, new String[] {"STATUS_CHANGED", actor + " approved your request.", "SUCCESS"});
            case "ACCESS_REQUEST_DENIED": {
                String reason = details != null && details.contains(": ") ? " — " + details.substring(details.indexOf(": ") + 2) : "";
                return p.apply(actorType, new String[] {"TICKET_CLOSED", actor + " denied your request" + reason + ". No access was granted.", "FAILED"});
            }
            case "ACCESS_REQUEST_FULFILLING":
                return p.apply(actorType, new String[] {"CORRECTIVE_ACTION_STARTED", who + " is updating your access permissions in Active Directory.", "IN_PROGRESS"});
            case "ACCESS_REQUEST_VERIFIED":
                return p.apply(actorType, new String[] {"VERIFICATION_PASSED", "IT verified that you can open the shared drive with the access you asked for.", "SUCCESS"});
            case "ACCESS_REQUEST_VERIFY_FAILED":
                return p.apply(actorType, new String[] {"VERIFICATION_FAILED", "IT couldn't confirm your access yet. A technician will review it.", "FAILED"});
            case "AWAITING_REQUESTER":
                return p.apply(actorType, new String[] {"STATUS_CHANGED", "The technician is waiting for your reply.", "INFO"});
            default:
                // Work notes, attachments, withdrawn notes, related reports: technicians only.
                return new Projected(at, actorType, actor, details, "STATUS_CHANGED", a.getAction().replace("_", " ").toLowerCase(Locale.ROOT), "INFO", "INTERNAL");
        }
    }

    private int projectActivities(Instant since) {
        List<TicketActivity> rows = db.top(2000, "from TicketActivity a where a.environmentId = :env and a.timestamp >= :since and a.action <> 'COMMENT_ADDED'"
                + " order by a.timestamp, a.id", TicketActivity.class, "since", since);
        Map<String, String> requesterName = new HashMap<>();
        int n = 0;
        for (TicketActivity a : rows) {
            if (SystemOperators.AUTOMATION_NAME.equals(a.getActor())) continue; // the executor records its own steps
            String name = requesterName.computeIfAbsent(a.getTicketId(), id -> {
                Ticket t = db.find(Ticket.class, id);
                Employee e = t == null ? null : db.find(Employee.class, t.getRequestingEmployeeId());
                return e == null ? "" : e.getDisplayName();
            });
            Projected e = eventFromActivity(a, name);
            if (e != null && recordEvent(new EventInput(a.getTicketId(), e.at(), e.category(), e.description(), e.detail(), e.actorType(), e.actorName(), null, null,
                    e.outcome(), null, e.visibility(), "ACTIVITY", "act:" + a.getId()))) n++;
        }
        return n;
    }

    private int projectComments(Instant since) {
        List<TicketComment> rows = db.top(1000, "from TicketComment c where c.environmentId = :env and c.createdAt >= :since and c.visibility = 'CUSTOMER'"
                + " and c.authorType in ('TECHNICIAN', 'SYSTEM') order by c.createdAt, c.id", TicketComment.class, "since", since);
        int n = 0;
        for (TicketComment c : rows) {
            String actorType = SystemOperators.AUTOMATION_NAME.equals(c.getAuthorName()) ? "AUTOMATION" : "SYSTEM".equals(c.getAuthorType()) ? "SYSTEM" : "TECHNICIAN";
            if (recordEvent(new EventInput(c.getTicketId(), c.getCreatedAt(), "TECHNICIAN_NOTE", c.getBody(), null, actorType, c.getAuthorName(), null, null, "INFO", null, null,
                    "COMMENT", "comment:" + c.getId()))) n++;
        }
        return n;
    }

    public static String friendlyService(String name, String displayName) {
        String known = SERVICE_NAMES.get(name);
        if (known != null) return known;
        return displayName != null && !displayName.isEmpty() ? displayName + " service" : name + " service";
    }

    public record Said(String category, String text) {
    }

    private static String group1(String pattern, String text) {
        Matcher m = Pattern.compile(pattern).matcher(text);
        return m.find() ? m.group(1) : null;
    }

    /** Employee-facing wording for an audited action on one of the ticket's resources. */
    public static Said describeAudit(String action, String details, String relatedId, String where) {
        String d = details != null ? details : "";
        String rel = relatedId != null ? relatedId : "";
        if ("DEVICE_SERVICE_CHANGE".equals(action)) {
            String status = group1("set to (\\w+)", d);
            String svc = friendlyService(rel, group1(": (.+) set to", d));
            return new Said("CORRECTIVE_ACTION_COMPLETED", "Running".equals(status) ? "started the " + svc + " on " + where : "stopped the " + svc + " on " + where);
        }
        String fixed = "CORRECTIVE_ACTION_COMPLETED";
        String diag = "DIAGNOSTIC_PERFORMED";
        Said hit = switch (action) {
            case "REMOTE_SESSION_CONNECT" -> new Said(diag, "connected to " + where + " remotely to investigate");
            case "REMOTE_SESSION_DENIED" -> new Said(diag, "tried to connect to " + where + " remotely");
            case "REMOTE_SESSION_DISCONNECT" -> new Said(diag, "ended the remote session to " + where);
            case "HARDWARE_DIAGNOSTICS" -> new Said(diag, "ran hardware diagnostics on " + where);
            case "DEVICE_HARDWARE_SCAN" -> new Said(diag, "scanned " + where + " for hardware changes");
            case "WINDOWS_UPDATE_SCAN" -> new Said(diag, "checked " + where + " for Windows updates");
            case "WINDOWS_UPDATE_INSTALL" -> new Said(fixed, "installed Windows updates on " + where);
            case "DEVICE_NETWORK_ADAPTER" -> new Said(fixed, d.contains("Ethernet enabled") && !d.contains("Ethernet disabled")
                    ? "re-enabled the network adapter on " + where : "changed the network adapter settings on " + where);
            case "DEVICE_DNS_CHANGE" -> new Said(fixed, "updated the DNS (name lookup) settings on " + where);
            case "DEVICE_IP_CONFIG" -> new Said(fixed, "updated the IP address settings on " + where);
            case "DEVICE_SERVICE_STARTTYPE" -> new Said(fixed, "changed the startup setting of the " + friendlyService(rel, group1(": (.+?) startup", d)) + " on " + where);
            case "DEVICE_RESTART" -> new Said(fixed, "restarted " + where);
            case "DEVICE_SYNC" -> new Said(fixed, "synced " + where + " with Intune (device management)");
            case "DEVICE_INTUNE_ENROLL" -> new Said(fixed, "enrolled " + where + " in Intune (device management)");
            case "DEVICE_DRIVER_CHANGE" -> new Said(fixed, "updated a device driver on " + where);
            case "DEVICE_DRIVER_INSTALL_FAILED" -> new Said(fixed, "tried to install a device driver on " + where);
            case "DEVICE_SFC" -> new Said(fixed, "ran a Windows system file check on " + where);
            case "DEVICE_DISM" -> new Said(fixed, "repaired the Windows component store on " + where);
            case "DEVICE_APP_DEPLOY" -> new Said(fixed, "installed software on " + where);
            case "DEVICE_APP_UNINSTALL" -> new Said(fixed, "removed software from " + where);
            case "DEVICE_MAINTENANCE" -> new Said(fixed, "ran a repair on " + where);
            case "DEVICE_BITLOCKER_ENABLE" -> new Said(fixed, "turned on drive encryption on " + where);
            case "DEVICE_REMOTE_DESKTOP" -> new Said(fixed, "changed remote access settings on " + where);
            case "DEVICE_PRIMARY_USER" -> new Said(fixed, "updated who " + where + " is registered to");
            case "DEVICE_END_PROCESS" -> new Said(fixed, "closed an unresponsive program on " + where);
            case "REGISTRY_SET" -> new Said(fixed, "changed a system setting on " + where);
            case "REGISTRY_DELETE" -> new Said(fixed, "removed a system setting on " + where);
            case "UNLOCK_AD_ACCOUNT" -> new Said(fixed, "unlocked your account");
            case "ENABLE_AD_ACCOUNT" -> new Said(fixed, "restored access to your account");
            case "DISABLE_AD_ACCOUNT" -> new Said(fixed, "disabled your account");
            case "RESET_PASSWORD" -> new Said(fixed, "reset your password — you'll be given the new one separately");
            case "SET_ACCOUNT_EXPIRATION" -> new Said(fixed, "updated your account's expiry date");
            case "SET_PASSWORD_NEVER_EXPIRES" -> new Said(fixed, "updated your account's password settings");
            case "ENTRA_MANUAL_SYNC" -> new Said(fixed, "synced your account to Microsoft Entra ID");
            case "ENTRA_REVOKE_SESSIONS" -> new Said(fixed, "signed your account out of all sessions");
            case "MOVE_OU" -> new Said(fixed, "updated your account's directory settings");
            case "UPDATE_EMPLOYEE" -> new Said(fixed, "updated your account details");
            case "ADD_GROUP_MEMBER", "REMOVE_GROUP_MEMBER" -> new Said(fixed, "updated your access permissions");
            case "LICENSE_ASSIGN" -> new Said(fixed, "assigned a software license to your account");
            case "LICENSE_REMOVE" -> new Said(fixed, "removed a software license from your account");
            case "ENTRA_APP_ASSIGN" -> new Said(fixed, "gave your account access to an application");
            case "ENTRA_ROLE_ASSIGN" -> new Said(fixed, "updated your account's administrative roles");
            case "MAILBOX_CHANGE" -> new Said(fixed, "updated your mailbox settings");
            case "PRINTER_RESTART_SPOOLER" -> new Said(fixed, "restarted the print queue on " + where);
            case "PRINTER_STATUS_CHANGE" -> new Said(fixed, d.contains("Online") ? "brought " + where + " back online" : "changed the status of " + where);
            case "PRINTER_CLEAR_QUEUE" -> new Said(fixed, "cleared stuck print jobs on " + where);
            case "PRINTER_REINSTALL_DRIVER" -> new Said(fixed, "reinstalled the driver for " + where);
            case "PRINTER_SUPPLY" -> new Said(fixed, "replaced a supply in " + where);
            case "WORK_ORDER_CREATED" -> new Said("ISSUE_IDENTIFIED", "opened a hardware repair order for " + where);
            case "REPAIR_WORK_ORDER" -> new Said(fixed, "worked on the hardware repair for " + where);
            case "PART_ORDERED" -> new Said("CORRECTIVE_ACTION_STARTED", "ordered a replacement part for " + where);
            case "ONSITE_CABLE_RECONNECT" -> new Said(fixed, "reconnected the network cable on " + where);
            case "REPAIR_VERIFIED" -> new Said("VERIFICATION_PASSED", "verified the hardware repair on " + where);
            case "ASSET_CHECK_OUT" -> new Said(fixed, "assigned equipment to you");
            case "DRIVE_MAP" -> new Said(fixed, "mapped a network drive for you");
            case "DRIVE_UNMAP" -> new Said(fixed, "removed an old network drive mapping");
            case "DRIVE_RECONNECT" -> new Said(fixed, "reconnected your network drive");
            case "GPUPDATE" -> new Said(fixed, "refreshed Group Policy on " + where);
            case "ADD_NESTED_GROUP" -> new Said(fixed, "updated group permissions for your team");
            case "FILE_SHARE_PERMISSION", "FILE_SHARE_NTFS" -> new Said(fixed, "updated permissions on the shared drive");
            case "FILE_SHARE_FOLDER_ACL" -> new Said(fixed, "updated folder permissions on the shared drive");
            case "FILE_SHARE_UPDATE" -> new Said(fixed, "updated the shared drive's settings");
            case "FILE_SERVER_STORAGE" -> new Said(fixed, "freed up space on the file server");
            case "GPO_DRIVE_MAPS" -> new Said(fixed, "updated the drive mapping policy");
            case "DNS_RECORD_CHANGE" -> new Said(fixed, "corrected the file server's name record");
            case "INFRA_SERVICE_START" -> new Said(fixed, "restarted a service on the file server");
            case "NETWORK_RESOURCE_STATUS_CHANGE" -> new Said(fixed, "brought network equipment back online");
            case "ASSIGN_COMPUTER" -> new Said(fixed, "assigned a computer to you");
            default -> null;
        };
        if (hit != null) return hit;
        if (NOT_TROUBLESHOOTING.matcher(action).find()) return null;
        return new Said(fixed, "made a change related to " + where);
    }

    private record TicketRef(String id, Instant createdAt, String requester) {
    }

    private int projectAudits(Instant since) {
        List<AuditEvent> audits = db.top(2000, "select a from AuditEvent a where a.environmentId = :env and a.timestamp >= :since and exists (select 1 from SimOperator o"
                + " where o.environmentId = a.environmentId and o.id = a.actorId and o.system = false) order by a.timestamp, a.id", AuditEvent.class, "since", since);
        List<AuditEvent> relevant = audits.stream().filter(a -> !NOT_TROUBLESHOOTING.matcher(a.getAction()).find() && (truthy(a.getTargetId()) || truthy(a.getRelatedId())))
                .toList();
        if (relevant.isEmpty()) return 0;
        // Tickets still being worked (or within their closure window).
        Map<String, List<TicketRef>> byResource = new HashMap<>();
        for (Ticket t : db.list("from Ticket t where t.environmentId = :env and t.archived = false and t.status <> 'CLOSED' order by t.createdAt, t.id", Ticket.class)) {
            Set<String> ids = new LinkedHashSet<>(resolution.ticketResourceIds(t));
            ids.add(t.getRequestingEmployeeId());
            for (String r : ids) byResource.computeIfAbsent(r, k -> new ArrayList<>()).add(new TicketRef(t.getId(), t.getCreatedAt(), t.getRequestingEmployeeId()));
        }
        Set<String> targetIds = new LinkedHashSet<>();
        relevant.forEach(a -> {
            if (truthy(a.getTargetId())) targetIds.add(a.getTargetId());
            if (truthy(a.getRelatedId())) targetIds.add(a.getRelatedId());
        });
        Map<String, Device> deviceById = new HashMap<>();
        db.list("from Device d where d.environmentId = :env and d.id in :ids", Device.class, "ids", targetIds).forEach(d -> deviceById.put(d.getId(), d));
        Map<String, Printer> printerById = new HashMap<>();
        db.list("from Printer p where p.environmentId = :env and p.id in :ids", Printer.class, "ids", targetIds).forEach(p -> printerById.put(p.getId(), p));

        int n = 0;
        for (AuditEvent a : relevant) {
            Map<String, TicketRef> matches = new LinkedHashMap<>();
            for (String key : new String[] {a.getTargetId(), a.getRelatedId()}) {
                if (!truthy(key)) continue;
                for (TicketRef t : byResource.getOrDefault(key, List.of())) if (!t.createdAt().isAfter(a.getTimestamp())) matches.put(t.id(), t);
            }
            for (TicketRef t : matches.values()) {
                Device device = a.getTargetId() != null ? deviceById.get(a.getTargetId()) : null;
                Printer printer = a.getTargetId() != null ? printerById.get(a.getTargetId()) : null;
                String where = device != null ? (t.requester().equals(device.getAssignedEmployeeId()) ? "your computer (" + device.getHostname() + ")" : "the computer " + device.getHostname())
                        : printer != null ? "the printer " + printer.getName() : "Employee".equals(a.getTargetType()) ? "your account" : "a system related to your ticket";
                Said said = describeAudit(a.getAction(), a.getDetails(), a.getRelatedId(), where);
                if (said == null) continue;
                String text = a.isSuccess() ? "The technician " + said.text() + "."
                        : said.text().startsWith("tried") ? "The technician " + said.text() + ", but it didn't succeed."
                                : "The technician tried to " + ("DIAGNOSTIC_PERFORMED".equals(said.category()) ? "investigate" : "fix something on") + " " + where
                                        + ", but that attempt didn't succeed.";
                String outcome = a.isSuccess() ? ("DIAGNOSTIC_PERFORMED".equals(said.category()) ? "INFO" : "SUCCESS") : "FAILED";
                String detail = (a.getAction() + ": " + (a.getDetails() != null ? a.getDetails() : "")).strip();
                if (recordEvent(new EventInput(t.id(), a.getTimestamp(), said.category(), text, detail, "TECHNICIAN", a.getActorName(), null,
                        device != null ? device.getHostname() : printer != null ? printer.getName() : null, outcome, null, null, "AUDIT", "audit:" + a.getId() + ":" + t.id()))) n++;
            }
        }
        return n;
    }

    private static boolean truthy(String s) {
        return s != null && !s.isEmpty();
    }

    // ── stage and read models ──

    /** The current stage, from the ticket's status and what has happened since the last reopen. */
    public static String stageFor(String status, String assignedTechnicianId, List<String> categories) {
        if ("CLOSED".equals(status)) return "CLOSED";
        if ("RESOLVED".equals(status)) return "RESOLVED";
        int lastReopen = categories.lastIndexOf("TICKET_REOPENED");
        List<String> current = categories.subList(lastReopen + 1, categories.size());
        for (int i = current.size() - 1; i >= 0; i--) {
            switch (current.get(i)) {
                case "VERIFICATION_STARTED":
                    return "VERIFYING";
                case "CORRECTIVE_ACTION_STARTED", "CORRECTIVE_ACTION_COMPLETED":
                    return "APPLYING_FIX";
                case "ISSUE_IDENTIFIED", "DIAGNOSTIC_PERFORMED", "VERIFICATION_FAILED":
                    return "DIAGNOSING";
                case "INVESTIGATION_STARTED":
                    return "INVESTIGATING";
                case "AUTOMATION_STOPPED":
                    return assignedTechnicianId != null ? "INVESTIGATING" : "WAITING";
                default:
                    break;
            }
        }
        return "IN_PROGRESS".equals(status) ? "INVESTIGATING" : "WAITING";
    }

    private ObjectNode view(TicketEvent e, boolean staff) {
        ObjectNode o = mapper.createObjectNode();
        o.put("id", e.getId());
        o.put("at", JsonConfig.JS_ISO.format(e.getAt()));
        o.put("category", e.getCategory());
        o.put("categoryLabel", EVENT_CATEGORY_LABELS.getOrDefault(e.getCategory(), e.getCategory()));
        o.put("description", e.getDescription());
        o.put("actorType", e.getActorType());
        o.put("actorName", e.getActorName());
        o.put("onBehalfOf", e.getOnBehalfOf());
        o.put("resource", e.getResource());
        o.put("outcome", e.getOutcome());
        o.put("diagnostic", e.getDiagnostic());
        if (staff) {
            o.put("detail", e.getDetail());
            o.put("visibility", e.getVisibility());
        }
        return o;
    }

    private ObjectNode automationView(AutomationRun run) {
        if (run == null) return null;
        String name = SystemOperators.AUTOMATION_NAME;
        ObjectNode o = mapper.createObjectNode();
        switch (run.getStatus()) {
            case "QUEUED", "RUNNING" -> o.put("state", "RUNNING").put("label", name + " is working on this now.");
            case "SUCCEEDED" -> o.put("state", "SUCCEEDED").put("label", name + " fixed this issue and IT's checks verified it.");
            case "TAKEN_OVER" -> o.put("state", "TAKEN_OVER").put("label", (run.getTakenOverByName() != null ? run.getTakenOverByName() : "A technician") + " took over from " + name + ".");
            default -> o.put("state", "FAILED").put("label", name + " couldn't fix this automatically. Your ticket is waiting for a technician to review it.")
                    .put("reason", run.getFailureReason());
        }
        return o;
    }

    /**
     * The timeline and live state of one ticket; null when it doesn't exist. Employee audience sees only customer-visible
     * events (ownership is checked by the caller). Call inside a transaction.
     */
    public ObjectNode ticketTimeline(String ticketId, boolean staff, long afterId) {
        Ticket ticket = ticketId == null ? null : db.find(Ticket.class, ticketId);
        if (ticket == null) return null;
        List<TicketEvent> all = db.list("from TicketEvent e where e.environmentId = :env and e.ticketId = :t" + (staff ? "" : " and e.visibility = 'CUSTOMER'")
                + " order by e.at, e.id", TicketEvent.class, "t", ticketId);
        String stage = stageFor(ticket.getStatus(), ticket.getAssignedTechnicianId(), all.stream().map(TicketEvent::getCategory).toList());
        SimOperator tech = ticket.getAssignedTechnicianId() == null ? null : db.find(SimOperator.class, ticket.getAssignedTechnicianId());
        AutomationRun run = db.first("from AutomationRun r where r.environmentId = :env and r.ticketId = :t", AutomationRun.class, "t", ticketId).orElse(null);
        ObjectNode auto = automationView(run);
        if (auto != null && !staff) auto.remove("reason");

        ObjectNode out = mapper.createObjectNode();
        ObjectNode t = out.putObject("ticket");
        t.put("id", ticket.getId());
        t.put("status", ticket.getStatus());
        t.put("statusLabel", statusLabel(ticket.getStatus()));
        t.put("stage", stage);
        t.put("stageLabel", STAGE_LABELS.get(stage));
        t.put("assignedTo", tech != null ? tech.getDisplayName() : null);
        t.put("assignedToAutomation", tech != null && tech.isSystem());
        t.set("automation", auto);
        t.put("updatedAt", JsonConfig.JS_ISO.format(ticket.getUpdatedAt()));
        ArrayNode events = out.putArray("events");
        long lastId = 0;
        for (TicketEvent e : all) {
            if (e.getId() > afterId) events.add(view(e, staff));
            lastId = Math.max(lastId, e.getId());
        }
        out.put("lastId", lastId);
        return out;
    }

    /** Staff activity view with the automation run (GET /tickets/{id}/activity). */
    public ObjectNode staffActivity(String ticketId, long afterId) {
        return tx.execute(x -> {
            ObjectNode t = ticketTimeline(ticketId, true, afterId);
            if (t != null) t.set("automation", automation.automationStatus(ticketId));
            return t;
        });
    }

    /** Stream payload for staff: the timeline with the run nested in the ticket (legacy stream route). */
    public ObjectNode staffStreamPayload(String ticketId, long afterId) {
        return tx.execute(x -> {
            ObjectNode t = ticketTimeline(ticketId, true, afterId);
            if (t != null) ((ObjectNode) t.get("ticket")).set("automationRun", automation.automationStatus(ticketId));
            return t;
        });
    }

    public boolean ticketExists(String ticketId) {
        Boolean b = tx.execute(x -> ticketId != null && db.find(Ticket.class, ticketId) != null);
        return Boolean.TRUE.equals(b);
    }

    /** Whether a staff login is still usable (for long-lived streams). */
    public boolean operatorStillAllowed(String operatorId) {
        Boolean b = tx.execute(x -> {
            SimOperator o = db.find(SimOperator.class, operatorId);
            return o != null && o.getDeletedAt() == null && o.getDisabledAt() == null;
        });
        return Boolean.TRUE.equals(b);
    }
}
