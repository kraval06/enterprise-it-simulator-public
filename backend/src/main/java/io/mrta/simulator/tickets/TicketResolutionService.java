package io.mrta.simulator.tickets;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.common.org.Catalogs;
import io.mrta.simulator.common.tenancy.Db;
import io.mrta.simulator.domain.model.AccessRequest;
import io.mrta.simulator.domain.model.Device;
import io.mrta.simulator.domain.model.Employee;
import io.mrta.simulator.domain.model.FileShare;
import io.mrta.simulator.domain.model.Ticket;
import io.mrta.simulator.domain.model.TicketActivity;
import io.mrta.simulator.shares.DriveMapService;
import io.mrta.simulator.shares.ShareAccessService;
import io.mrta.simulator.simaudit.AuditEvent;
import java.time.Instant;
import java.time.ZoneOffset;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.stream.Collectors;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;

/**
 * Port of ticketResolutionService.ts. Every Resolved ticket carries notes: automatic ones are built only from what was
 * recorded (validated conditions, audited actions on the ticket's resources, the scenario's root cause); manual ones are the
 * technician's cause / action / verification. Attribution keeps the assignee, the fixer (correctiveAction*, from the audit
 * log), the note author and the status changer apart.
 */
@Service
@Transactional(readOnly = true, noRollbackFor = RuntimeException.class)
public class TicketResolutionService {

    public static final String SYSTEM_RESOLVER = "Resolution Monitor (automatic validation)";

    /** Audit actions that look at or connect to something without changing it. */
    static final Set<String> NON_CORRECTIVE = Set.of("REMOTE_SESSION_CONNECT", "REMOTE_SESSION_DISCONNECT", "REMOTE_SESSION_DENIED", "HINT_REVEALED",
            "PERMISSION_DENIED", "HARDWARE_DIAGNOSTICS", "DEVICE_HARDWARE_SCAN", "WINDOWS_UPDATE_SCAN", "CREATE_TICKET", "PORTAL_COMMENT", "PORTAL_TICKET_INTAKE",
            "TICKET_STATUS_CHANGE", "AUTOMATION_STARTED", "AUTOMATION_FAILED", "AUTOMATION_TAKEN_OVER", "AUTOMATION_SUCCEEDED", "TICKET_AUTO_RESOLVED",
            "TICKET_AUTO_REOPENED", "TICKET_AUTO_CLOSED", "TICKET_AUTO_UNASSIGNED", "TICKET_REOPENED_BY_REQUESTER");

    private static final DateTimeFormatter HMS = DateTimeFormatter.ofPattern("HH:mm:ss").withZone(ZoneOffset.UTC);

    public record CorrectiveAction(Instant at, String actorId, String actorName, String action, String details) {
    }

    /** The structured technician notes; a plain string is also accepted (see {@link #composeManualNotes}). */
    public record ManualResolution(String cause, boolean causeUnknown, String action, String verification) {
    }

    private final Db db;
    private final Catalogs catalogs;
    private final ObjectMapper mapper;
    private final ShareAccessService shareAccess;
    private final DriveMapService drives;

    public TicketResolutionService(Db db, Catalogs catalogs, ObjectMapper mapper, ShareAccessService shareAccess, DriveMapService drives) {
        this.db = db;
        this.catalogs = catalogs;
        this.mapper = mapper;
        this.shareAccess = shareAccess;
        this.drives = drives;
    }

    /** Ids of everything the ticket is about: check arguments, scenario data, device and asset. */
    public List<String> ticketResourceIds(Ticket t) {
        Set<String> ids = new LinkedHashSet<>();
        if (t.getResolutionCheck() != null && !t.getResolutionCheck().isEmpty()) {
            for (var c : ResolutionValidator.splitCheck(t.getResolutionCheck())) c.args().stream().filter(a -> a.length() >= 20).forEach(ids::add);
        }
        if (t.getScenarioDataJson() != null && !t.getScenarioDataJson().isEmpty()) {
            try {
                JsonNode data = mapper.readTree(t.getScenarioDataJson());
                if (data.isObject()) data.properties().forEach(e -> {
                    if (e.getValue().isString() && e.getValue().asString().length() >= 20) ids.add(e.getValue().asString());
                });
            } catch (RuntimeException e) {
                // malformed metadata: no ids from it
            }
        }
        if (t.getAffectedDeviceId() != null) ids.add(t.getAffectedDeviceId());
        if (t.getAffectedAssetId() != null) ids.add(t.getAffectedAssetId());
        return new ArrayList<>(ids);
    }

    /**
     * Successful, state-changing audited actions by real operators (or Automated Support) on the ticket's resources between
     * {@code since} and {@code until}, newest first.
     */
    public List<CorrectiveAction> correctiveActionsFor(Ticket t, Instant since, Instant until) {
        List<String> ids = ticketResourceIds(t);
        if (ids.isEmpty()) return List.of();
        List<AuditEvent> rows = db.top(25, "select a from AuditEvent a, SimOperator o where a.environmentId = :env and o.environmentId = :env and o.id = a.actorId"
                + " and a.success = true and a.timestamp >= :since and a.timestamp <= :until and (a.targetId in :ids or a.relatedId in :ids)"
                // Look-only actions are left out in the query, before the limit: any number of them after the fix must not
                // push the fix itself out of the newest 25.
                + " and a.action not in :lookOnly and (o.system = false or o.username = :auto) order by a.timestamp desc, a.id desc", AuditEvent.class,
                "since", since, "until", until, "ids", ids, "lookOnly", NON_CORRECTIVE, "auto", SystemOperators.AUTOMATION_USERNAME);
        return rows.stream()
                .map(r -> new CorrectiveAction(r.getTimestamp(), r.getActorId(), r.getActorName(), r.getAction(), r.getDetails())).toList();
    }

    private static String human(String action) {
        return action.replace("_", " ").toLowerCase(Locale.ROOT);
    }

    public String rootCauseOf(String scenarioId) {
        if (scenarioId == null) return null;
        for (JsonNode s : catalogs.current().path("scenarios")) if (scenarioId.equals(s.path("id").asString())) return s.path("rootCause").asString();
        return null;
    }

    /** The factual note for an automatic resolution. */
    public String automaticResolutionNote(String scenarioId, List<String> satisfied, List<CorrectiveAction> actions, Instant at) {
        String root = rootCauseOf(scenarioId);
        List<String> lines = new ArrayList<>();
        lines.add("Cause: " + (root != null ? root : "not recorded for this ticket (no scenario metadata)."));
        if (!actions.isEmpty()) {
            List<CorrectiveAction> shown = new ArrayList<>(actions.subList(0, Math.min(3, actions.size())));
            Collections.reverse(shown);
            lines.add("Action taken: " + shown.stream().map(a -> a.actorName() + " — " + human(a.action()) + (a.details() != null && !a.details().isEmpty() ? " (" + a.details() + ")" : "")
                    + " at " + HMS.format(a.at()) + " UTC").collect(Collectors.joining("; ")) + ".");
        } else {
            lines.add("Action taken: no corrective action was recorded in the audit log for this ticket's resources; the fixed state was observed by the validator.");
        }
        lines.add("Verification: automated validation passed at " + HMS.format(at) + " UTC — " + String.join(" ", satisfied));
        return String.join("\n", lines);
    }

    private static String trim(Object v) {
        return v == null ? "" : String.valueOf(v).strip();
    }

    /**
     * Builds a technician's notes from structured parts (a map with cause / causeUnknown / action / verification) or validates
     * free text. Requires a real action and verification; the cause may be marked unknown.
     */
    public static String composeManualNotes(Object input) {
        if (input == null) return null;
        if (input instanceof String s) {
            String text = s.strip();
            if (text.isEmpty()) return null;
            if (text.length() < 20) throw ApiException.status(400, "Resolution notes are too short — say what was done and how the fix was verified.");
            return text;
        }
        if (!(input instanceof Map<?, ?> m)) return null;
        boolean unknown = Boolean.TRUE.equals(m.get("causeUnknown")) || (m.get("causeUnknown") != null && !(m.get("causeUnknown") instanceof Boolean)
                && !"".equals(m.get("causeUnknown")) && !Integer.valueOf(0).equals(m.get("causeUnknown")));
        String action = trim(m.get("action"));
        String verification = trim(m.get("verification"));
        String cause = unknown ? "" : trim(m.get("cause"));
        if (action.isEmpty() && verification.isEmpty() && cause.isEmpty()) return null;
        if (action.length() < 10) throw ApiException.status(400, "Describe the action performed (at least 10 characters).");
        if (verification.length() < 5) throw ApiException.status(400, "Describe how the fix was verified (at least 5 characters).");
        if (!unknown && cause.length() < 3) throw ApiException.status(400, "Enter the cause, or mark it as unknown.");
        return "Cause: " + (unknown ? "Unknown — root cause not determined." : cause) + "\nAction taken: " + action + "\nVerification: " + verification;
    }

    /** When the current attempt started: creation, or the latest reopen. */
    public Instant workStartedAt(String ticketId, Instant createdAt) {
        return db.first("from TicketActivity a where a.environmentId = :env and a.ticketId = :t and a.action in ('AUTO_REOPENED', 'REOPENED_BY_REQUESTER')"
                + " order by a.timestamp desc, a.id desc", TicketActivity.class, "t", ticketId).map(TicketActivity::getTimestamp).orElse(createdAt);
    }

    /** Clears a resolution that no longer stands (the old notes go to the activity log). */
    public static void clearResolution(Ticket t) {
        t.setResolutionNotes(null).setResolvedByType(null).setResolvedByName(null).setResolvedByOperatorId(null).setCorrectiveActionByName(null)
                .setCorrectiveActionById(null).setResolutionNotesBy(null);
    }

    // ── access requests (accessRequestService.verifyAccessRequest / accessRequestNotes) ──

    public record Verification(boolean ok, boolean accessOk, String level, String text) {
    }

    private static String label(String level) {
        String l = level == null ? null : ShareAccessService.ACCESS_LABEL.get(level);
        return l == null ? "undefined" : l;
    }

    public Verification verifyAccessRequest(AccessRequest req) {
        FileShare share = db.find(FileShare.class, req.getShareId());
        var a = shareAccess.effectiveShareAccess(req.getEmployeeId(), req.getShareId());
        Device device = drives.primaryDeviceFor(req.getEmployeeId());
        var reach = drives.probePath(share.getUncPath(), req.getEmployeeId(), device == null ? null : device.getId());
        boolean exact = a.level().equals(req.getLevel());
        String text = "Effective access is " + label(a.level()) + " (share " + label(a.shareLevel()) + ", NTFS " + label(a.ntfsLevel())
                + (a.grantedVia().isEmpty() ? "" : ", via " + String.join(", ", a.grantedVia())) + "); " + share.getUncPath() + " "
                + (reach.ok() ? "opens" : "does not open (" + reach.error() + (reach.detail() != null && !reach.detail().isEmpty() ? " — " + reach.detail() : "") + ")")
                + " from " + (device != null ? device.getHostname() : "the data center (no primary computer)") + ".";
        return new Verification(exact && reach.ok(), exact, a.level(), text);
    }

    public AccessRequest accessRequestFor(String ticketId) {
        return db.first("from AccessRequest r where r.environmentId = :env and r.ticketId = :t", AccessRequest.class, "t", ticketId).orElse(null);
    }

    public String accessRequestNotes(String ticketId, String resolverName) {
        AccessRequest req = accessRequestFor(ticketId);
        if (req == null) return null;
        FileShare share = db.find(FileShare.class, req.getShareId());
        Employee e = db.find(Employee.class, req.getEmployeeId());
        Verification v = verifyAccessRequest(req);
        return String.join("\n",
                "Request: " + label(req.getLevel()) + " access to " + share.getUncPath() + " for " + e.getDisplayName() + " (" + e.getUsername() + ")"
                        + (req.getDurationDays() != null && req.getDurationDays() != 0 ? ", temporary for " + req.getDurationDays() + " day(s)" : "") + ".",
                "Approval: " + (req.getDecidedByName() != null ? req.getDecidedByName() : "not recorded") + (req.isOverride() ? " (administrator override)" : "")
                        + (req.getDecidedAt() != null ? " at " + HMS.format(req.getDecidedAt()) + " UTC" : "")
                        + (req.getDecisionNote() != null && !req.getDecisionNote().isEmpty() ? " — \"" + req.getDecisionNote() + "\"" : "") + ".",
                "Fulfillment: added to the share's " + label(req.getLevel()) + " access group by " + (req.getFulfilledByName() != null ? req.getFulfilledByName() : resolverName) + ".",
                "AD group: " + (req.getGroupName() != null ? req.getGroupName() : "(not recorded)"),
                "Verification: " + (v.ok() ? e.getDisplayName() + " now has " + label(v.level()) + " access and the share opens." : "verification did not pass."),
                "Verification detail: " + v.text(),
                "Completed by: " + resolverName + ".");
    }
}
