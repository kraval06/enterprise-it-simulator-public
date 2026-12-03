package io.mrta.simulator.incidents;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.common.ids.Ids;
import io.mrta.simulator.common.json.ApiJson;
import io.mrta.simulator.common.tenancy.Db;
import io.mrta.simulator.devices.DeviceOps;
import io.mrta.simulator.domain.model.Department;
import io.mrta.simulator.domain.model.Device;
import io.mrta.simulator.domain.model.Employee;
import io.mrta.simulator.domain.model.EmployeeNotification;
import io.mrta.simulator.domain.model.MajorIncident;
import io.mrta.simulator.domain.model.MajorIncidentAffected;
import io.mrta.simulator.domain.model.TicketActivity;
import io.mrta.simulator.domain.model.MajorIncidentUpdate;
import io.mrta.simulator.domain.model.NetworkResource;
import io.mrta.simulator.domain.model.SimulationSession;
import io.mrta.simulator.domain.model.Ticket;
import io.mrta.simulator.domain.model.TicketComment;
import io.mrta.simulator.simaudit.SimAuditService;
import io.mrta.simulator.simidentity.SimActor;
import io.mrta.simulator.tickets.ResolutionValidator;
import io.mrta.simulator.tickets.TicketLifecycleService;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.function.Supplier;
import java.util.stream.Collectors;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * Port of the technician-facing half of majorIncidentService.ts: list/detail (the root check never leaves the server and
 * the root cause stays hidden until identified), ownership, notes, root cause, hand-made status changes and
 * communications. Not transactional itself: resolving runs the lifecycle sweep, which has its own transactions.
 */
@Service
public class MajorIncidentService {

    public static final List<String> STATUSES = List.of("INVESTIGATING", "IDENTIFIED", "MITIGATING", "MONITORING", "RESOLVED", "CLOSED");
    private static final List<String> DONE = List.of("RESOLVED", "CLOSED");

    public record Identified(boolean correct, String message) {
    }

    private final Db db;
    private final TransactionTemplate tx;
    private final DeviceOps ops;
    private final ResolutionValidator validator;
    private final TicketLifecycleService lifecycle;
    private final SimAuditService audit;
    private final ApiJson json;

    public MajorIncidentService(Db db, PlatformTransactionManager txm, DeviceOps ops, ResolutionValidator validator, TicketLifecycleService lifecycle, SimAuditService audit,
            ApiJson json) {
        this.db = db;
        this.tx = new TransactionTemplate(txm);
        this.ops = ops;
        this.validator = validator;
        this.lifecycle = lifecycle;
        this.audit = audit;
        this.json = json;
    }

    private <T> T inTx(Supplier<T> work) {
        return tx.execute(s -> work.get());
    }

    // ── catalog ──

    private JsonNode template(String scenarioId) {
        for (JsonNode t : ops.cat().path("incidents").path("templates")) if (t.path("id").asString().equals(scenarioId)) return t;
        return null;
    }

    public List<String> allowedTransitions(String status) {
        List<String> out = new ArrayList<>();
        ops.cat().path("incidents").path("transitions").path(status).forEach(s -> out.add(s.asString()));
        return out;
    }

    /** employeeWhere(scope): who an outage of this shape reaches. */
    List<Employee> affectedEmployees(JsonNode scope) {
        String kind = scope == null ? "ORG" : scope.path("kind").asString("ORG");
        String base = "from Employee e where e.environmentId = :env and e.employmentStatus = 'ACTIVE' and e.adEnabled = true";
        return switch (kind) {
            case "SITE" -> db.list(base + " and e.officeLocation in :s order by e.id", Employee.class, "s", io.mrta.simulator.common.org.Org.siteAliases(scope.path("site").asString()));
            case "DEPARTMENT" -> {
                List<String> names = new ArrayList<>();
                scope.path("departments").forEach(d -> names.add(d.asString()));
                yield db.list(base + " and e.departmentId in (select d.id from Department d where d.environmentId = :env and d.name in :n) order by e.id", Employee.class,
                        "n", names);
            }
            case "VPN_USERS" -> db.list(base + " and exists (select 1 from GroupMembership m, SecurityGroup g where m.environmentId = :env and g.environmentId = :env"
                    + " and m.employeeId = e.id and g.id = m.groupId and g.name in ('VPN-Users', 'VPN-FieldTechs')) order by e.id", Employee.class);
            default -> db.list(base + " order by e.id", Employee.class);
        };
    }

    // ── reads ──

    private MajorIncident require(String id) {
        MajorIncident inc = id == null ? null : db.find(MajorIncident.class, id);
        if (inc == null) throw ApiException.status(400, "No MajorIncident found");
        return inc;
    }

    private ObjectNode shape(MajorIncident inc, Instant now) {
        ObjectNode row = json.row(inc);
        row.remove(List.of("rootCauseSummary", "rootCheck", "departmentsJson", "servicesJson"));
        row.set("departments", json.mapper().readTree(inc.getDepartmentsJson()));
        row.set("services", json.mapper().readTree(inc.getServicesJson()));
        if (inc.getIdentifiedAt() != null) row.put("rootCause", inc.getRootCauseSummary());
        else row.putNull("rootCause");
        Instant end = inc.getResolvedAt() != null ? inc.getResolvedAt() : now;
        row.put("durationMs", end.toEpochMilli() - inc.getStartedAt().toEpochMilli());
        return row;
    }

    /** GET /major-incidents: the active (or paused) session's incidents, or every one with no session or scope=all; newest first. */
    public List<ObjectNode> list(boolean all) {
        return inTx(() -> {
            String sessionId = all ? null : db.first("from SimulationSession s where s.environmentId = :env and s.status in ('ACTIVE', 'PAUSED') order by s.startedAt desc, s.id",
                    SimulationSession.class).map(SimulationSession::getId).orElse(null);
            List<MajorIncident> rows = sessionId == null
                    ? db.top(100, "from MajorIncident i where i.environmentId = :env order by i.startedAt desc, i.id", MajorIncident.class)
                    : db.top(100, "from MajorIncident i where i.environmentId = :env and i.sessionId = :s order by i.startedAt desc, i.id", MajorIncident.class, "s", sessionId);
            Instant now = Instant.now();
            return rows.stream().map(r -> {
                ObjectNode o = shape(r, now);
                long tickets = db.count("select count(t) from Ticket t where t.environmentId = :env and t.majorIncidentId = :i", "i", r.getId());
                o.putObject("_count").put("tickets", tickets);
                o.put("ticketCount", tickets);
                return o;
            }).toList();
        });
    }

    private record Closure(boolean restored, boolean rootCauseDocumented, List<String> missing, boolean canResolve) {
    }

    private Closure closureRequirements(MajorIncident inc) {
        boolean restored = validator.validateResolution(inc.getRootCheck()).ok();
        List<String> missing = new ArrayList<>();
        // Generic on purpose: the validator's reason names the failing server, which is the answer.
        if (!restored) missing.add("Service restoration: the affected services are still failing their checks.");
        if (inc.getIdentifiedAt() == null) missing.add("Root cause: record it in the Root cause section. You can do this at any stage, including Monitoring.");
        return new Closure(restored, inc.getIdentifiedAt() != null, missing, !DONE.contains(inc.getStatus()) && missing.isEmpty());
    }

    public ObjectNode get(String id) {
        return inTx(() -> {
            MajorIncident inc = db.require(MajorIncident.class, id, "Major incident");
            Instant now = Instant.now();
            List<MajorIncidentUpdate> updates = db.list("from MajorIncidentUpdate u where u.environmentId = :env and u.incidentId = :i order by u.createdAt, u.id",
                    MajorIncidentUpdate.class, "i", id);
            List<Ticket> tickets = db.list("from Ticket t where t.environmentId = :env and t.majorIncidentId = :i order by t.createdAt, t.id", Ticket.class, "i", id);
            boolean restored = validator.validateResolution(inc.getRootCheck()).ok();
            ArrayNode ticketRows = json.arrayNode();
            int open = 0;
            int independent = 0;
            for (Ticket t : tickets) {
                boolean passing = validator.validateResolution(t.getResolutionCheck()).ok();
                ObjectNode o = ticketRows.addObject().put("id", t.getId()).put("number", t.getNumber()).put("status", t.getStatus()).put("shortDescription", t.getShortDescription());
                Employee e = db.find(Employee.class, t.getRequestingEmployeeId());
                ObjectNode re = o.putObject("requestingEmployee").put("id", e.getId()).put("displayName", e.getDisplayName());
                Department d = e.getDepartmentId() == null ? null : db.find(Department.class, e.getDepartmentId());
                if (d == null) re.putNull("department");
                else re.putObject("department").put("name", d.getName());
                Device dev = t.getAffectedDeviceId() == null ? null : db.find(Device.class, t.getAffectedDeviceId());
                if (dev == null) o.putNull("affectedDevice");
                else o.putObject("affectedDevice").put("id", dev.getId()).put("hostname", dev.getHostname());
                o.put("checkPassing", passing);
                boolean isOpen = !DONE.contains(t.getStatus());
                if (isOpen) open++;
                if (isOpen && restored && !passing) independent++;
            }
            Closure closure = closureRequirements(inc);
            ObjectNode out = shape(inc, now);
            out.set("updates", json.array(updates, json::row));
            out.set("tickets", ticketRows);
            out.put("restored", restored);
            out.putObject("progress").put("total", tickets.size()).put("open", open).put("resolved", tickets.size() - open).put("independent", independent);
            ObjectNode c = out.putObject("closure").put("restored", closure.restored()).put("rootCauseDocumented", closure.rootCauseDocumented()).put("canResolve", closure.canResolve());
            ArrayNode m = c.putArray("missing");
            closure.missing().forEach(m::add);
            ArrayNode allowed = out.putArray("allowedTransitions");
            allowedTransitions(inc.getStatus()).forEach(allowed::add);
            return out;
        });
    }

    // ── actions ──

    private void logUpdate(String incidentId, String kind, String body, String authorName, int recipients) {
        db.persist(new MajorIncidentUpdate(Db.env(), Ids.newId()).setIncidentId(incidentId).setKind(kind).setBody(body).setAuthorName(authorName).setRecipients(recipients));
        db.flush();
    }

    public void takeOwnership(String id, SimActor actor) {
        inTx(() -> {
            MajorIncident inc = require(id).setOwnerId(actor.id()).setOwnerName(actor.displayName());
            logUpdate(id, "STATUS", actor.displayName() + " took ownership.", actor.displayName(), 0);
            audit.log(actor, "MAJOR_INCIDENT_OWNER", "MajorIncident", id, inc.getNumber());
            return null;
        });
    }

    public void addInvestigationNote(String id, String body, SimActor actor) {
        String text = body.strip();
        if (text.isEmpty()) throw ApiException.status(400, "Write a note first.");
        inTx(() -> {
            require(id);
            logUpdate(id, "NOTE", text, actor.displayName(), 0);
            audit.log(actor, "MAJOR_INCIDENT_NOTE", "MajorIncident", id, text.length() > 200 ? text.substring(0, 200) : text);
            return null;
        });
    }

    /** Records (or corrects) the cause at any stage; a wrong claim is a note and never replaces a correct record. */
    public Identified identifyRootCause(String id, String resourceId, String component, String explanation, boolean explanationNotText, SimActor actor) {
        return inTx(() -> {
            MajorIncident inc = require(id);
            if (resourceId.isEmpty() || component.isEmpty()) throw ApiException.status(400, "Choose the failed resource and component.");
            NetworkResource resource = db.find(NetworkResource.class, resourceId);
            if (resource == null) throw ApiException.status(400, "That resource doesn't exist.");
            boolean correct = false;
            for (String c : inc.getRootCheck().split("&&", -1)) {
                String[] p = c.split(":", -1);
                String kind = p[0];
                if (p.length < 2 || !p[1].equals(resourceId)) continue;
                if (kind.equals("network_resource_online")) {
                    if (component.equals("Uplink")) correct = true;
                } else if (p.length > 2 && p[2].equals(component) && kind.startsWith("infra_")) {
                    correct = true;
                }
                if (correct) break;
            }
            // `${input.explanation?.trim()}` on a number or object: legacy's TypeError, after the lookups.
            if (explanationNotText) throw ApiException.status(400, "input.explanation?.trim is not a function");
            String note = explanation == null ? "" : explanation.strip();
            String claim = resource.getName() + " / " + component + (note.isEmpty() ? "" : ": " + note);
            audit.log(actor, "MAJOR_INCIDENT_IDENTIFY", "MajorIncident", id, inc.getNumber() + ": " + claim, correct, null);
            if (!correct) {
                logUpdate(id, "NOTE", "Suspected " + claim + ". The evidence doesn't support it: that component isn't why this is failing.", actor.displayName(), 0);
                return new Identified(false, resource.getName() + " / " + component + " isn't the cause of this incident. Keep investigating.");
            }
            JsonNode t = template(inc.getScenarioId());
            String before = inc.getStatus();
            Instant identifiedBefore = inc.getIdentifiedAt();
            String causeBefore = inc.getIdentifiedCause();
            boolean late = DONE.contains(before);
            inc.setStatus(before.equals("INVESTIGATING") ? "IDENTIFIED" : before).setIdentifiedAt(identifiedBefore != null ? identifiedBefore : Instant.now()).setIdentifiedCause(claim)
                    .setIdentifiedById(actor.id()).setTitle(t != null ? t.path("identifiedTitle").asString() : inc.getTitle())
                    .setOwnerId(inc.getOwnerId() != null ? inc.getOwnerId() : actor.id()).setOwnerName(inc.getOwnerName() != null ? inc.getOwnerName() : actor.displayName());
            logUpdate(id, "STATUS", "Root cause " + (identifiedBefore != null ? "updated" : "identified") + (late ? " after " + before.toLowerCase(Locale.ROOT) : "") + ": " + claim
                    + (causeBefore != null && !causeBefore.equals(claim) ? " (was: " + causeBefore + ")" : ""), actor.displayName(), 0);
            audit.log(actor, identifiedBefore != null ? "MAJOR_INCIDENT_ROOT_CAUSE_EDIT" : "MAJOR_INCIDENT_ROOT_CAUSE", "MajorIncident", id,
                    inc.getNumber() + " [" + before + "]: " + (causeBefore != null ? causeBefore : "(none)") + " → " + claim);
            return new Identified(true, identifiedBefore != null ? "Root cause updated." : "Root cause recorded.");
        });
    }

    /** A hand-made status change. Refusals say exactly what's missing and what to do next. */
    public void setStatus(String id, String status, String statusText, SimActor actor) {
        boolean resolved = inTx(() -> {
            MajorIncident inc = require(id);
            Instant now = Instant.now();
            String from = inc.getStatus();
            if (status == null || !STATUSES.contains(status)) throw ApiException.status(400, "Unknown incident status: " + statusText + ".");
            if (status.equals(from)) throw ApiException.status(400, "The incident is already " + status.toLowerCase(Locale.ROOT) + ".");
            if (status.equals("CLOSED") && !from.equals("RESOLVED")) throw ApiException.status(400, "Resolve the incident before closing it.");
            List<String> allowed = allowedTransitions(from);
            if (!allowed.contains(status)) {
                throw ApiException.status(400, "An incident can't move from " + from.toLowerCase(Locale.ROOT) + " to " + status.toLowerCase(Locale.ROOT) + " by hand."
                        + (allowed.isEmpty() ? "" : " From here it can go to: " + allowed.stream().map(s -> s.toLowerCase(Locale.ROOT)).collect(Collectors.joining(", ")) + "."));
            }
            Instant restoredAt = inc.getRestoredAt();
            Instant resolvedAt = inc.getResolvedAt();
            Instant closedAt = inc.getClosedAt();
            switch (status) {
                case "MITIGATING" -> {
                    if (inc.getIdentifiedAt() == null) throw ApiException.status(400, "Identify the root cause first.");
                }
                case "MONITORING" -> {
                    if (!validator.validateResolution(inc.getRootCheck()).ok()) throw ApiException.status(400, "The services aren't back yet, so there's nothing to monitor.");
                    if (restoredAt == null) restoredAt = now;
                }
                case "RESOLVED" -> {
                    Closure req = closureRequirements(inc);
                    if (!req.restored()) throw ApiException.status(400, "It can't be resolved yet: " + validator.validateResolution(inc.getRootCheck()).reason());
                    if (!req.rootCauseDocumented()) {
                        throw ApiException.status(400, "Record the root cause before resolving, so the incident has an accurate record. The Root cause section accepts it at any stage, including Monitoring.");
                    }
                    resolvedAt = now;
                    if (restoredAt == null) restoredAt = now;
                }
                case "CLOSED" -> closedAt = now;
                default -> {
                }
            }
            // Conditional on the status read above, so a concurrent sweep can't be overwritten.
            int moved = db.update("update MajorIncident i set i.status = :s, i.restoredAt = :ra, i.resolvedAt = :rv, i.closedAt = :ca where i.environmentId = :env and i.id = :id"
                    + " and i.status = :from", "s", status, "ra", restoredAt, "rv", resolvedAt, "ca", closedAt, "id", id, "from", from);
            if (moved == 0) throw ApiException.status(400, "The incident changed while you were working on it. Refresh and try again.");
            db.em().refresh(inc);
            logUpdate(id, "STATUS", "Status changed to " + status + ".", actor.displayName(), 0);
            audit.log(actor, "MAJOR_INCIDENT_STATUS", "MajorIncident", id, inc.getNumber() + " → " + status);
            return status.equals("RESOLVED");
        });
        if (resolved) {
            // Revalidate now. Passing tickets resolve then close in 60 s; tickets with a separate fault stay open.
            lifecycle.runLifecycleSweep(Instant.now());
            inTx(() -> {
                long stillOpen = db.count("select count(t) from Ticket t where t.environmentId = :env and t.majorIncidentId = :i and t.status not in ('RESOLVED', 'CLOSED')"
                        + " and t.archived = false", "i", id);
                if (stillOpen > 0) logUpdate(id, "SYSTEM", stillOpen + " related ticket(s) stay open: each still has its own unresolved problem.", "Service Desk", 0);
                return null;
            });
        }
    }

    /** Tells everyone affected, and comments on every related ticket. */
    public int publishCommunication(String id, String body, SimActor actor) {
        String text = body.strip();
        if (text.isEmpty()) throw ApiException.status(400, "Write the update first.");
        return inTx(() -> {
            MajorIncident inc = require(id);
            JsonNode t = template(inc.getScenarioId());
            List<Employee> everyone = affectedEmployees(t != null ? t.path("scope") : null);
            String title = inc.getNumber() + ": " + (inc.getIdentifiedAt() != null && t != null ? t.path("identifiedTitle").asString() : inc.getTitle());
            for (Employee e : everyone) {
                db.persist(new EmployeeNotification(Db.env(), Ids.newId()).setEmployeeId(e.getId()).setIncidentId(id).setTitle(title).setBody(text));
            }
            for (Ticket x : db.list("from Ticket t where t.environmentId = :env and t.majorIncidentId = :i and t.archived = false order by t.id", Ticket.class, "i", id)) {
                db.persist(new TicketComment(Db.env(), Ids.newId()).setTicketId(x.getId()).setAuthorType("TECHNICIAN").setAuthorName(actor.displayName())
                        .setBody("[" + inc.getNumber() + " update] " + text).setVisibility("CUSTOMER"));
            }
            logUpdate(id, "COMMUNICATION", text, actor.displayName(), everyone.size());
            audit.log(actor, "MAJOR_INCIDENT_COMMUNICATION", "MajorIncident", id, inc.getNumber() + ": sent to " + everyone.size() + " employee(s)");
            return everyone.size();
        });
    }

    // ── opened by Network Monitoring ──

    private static final List<String> OPEN = List.of("INVESTIGATING", "IDENTIFIED", "MITIGATING", "MONITORING");

    /** MI0001001…: the highest number + 1 (legacy nextNumber). */
    private String nextNumber() {
        String last = db.first("select i.number from MajorIncident i where i.environmentId = :env order by i.number desc", String.class).orElse(null);
        return String.format("MI%07d", (last != null ? Integer.parseInt(last.substring(2)) : 1000) + 1);
    }

    /**
     * majorIncidentService.createMonitoringIncident: Network Monitoring found one failing resource behind several open
     * tickets from different people. Opens an incident for it (or links to the open one about that resource) and
     * attaches the tickets. Null when the root check already passes. Runs in its own transaction.
     */
    public MajorIncident createMonitoringIncident(String resourceId, String rootCheck, String title, String summary, List<String> services, List<String> ticketIds,
            SimActor actor, Instant now) {
        if (inTx(() -> validator.validateResolution(rootCheck).ok())) return null;
        return inTx(() -> {
            MajorIncident existing = db.first("from MajorIncident i where i.environmentId = :env and i.status in :open and locate(lower(:r), lower(i.rootCheck)) > 0 order by i.id",
                    MajorIncident.class, "open", OPEN, "r", resourceId).orElse(null);
            MajorIncident inc = existing;
            if (inc == null) {
                SimulationSession session = db.first("from SimulationSession s where s.environmentId = :env and s.status in ('ACTIVE', 'PAUSED') order by s.id", SimulationSession.class)
                        .orElse(null);
                ArrayNode svc = json.arrayNode();
                services.forEach(svc::add);
                inc = db.persist(new MajorIncident(Db.env(), Ids.newId()).setNumber(nextNumber()).setTitle(title).setSeverity("SEV2").setStatus("INVESTIGATING")
                        .setScenarioId("monitoring_correlated").setSessionId(session != null ? session.getId() : null).setRootCheck(rootCheck).setRootCauseSummary(summary)
                        .setServicesJson(svc.toString()).setStartedAt(now));
            }
            List<Ticket> tickets = ticketIds.isEmpty() ? List.of()
                    : db.list("from Ticket t where t.environmentId = :env and t.id in :ids and t.majorIncidentId is null order by t.id", Ticket.class, "ids", ticketIds);
            for (Ticket t : tickets) {
                t.setMajorIncidentId(inc.getId());
                db.persist(new TicketActivity(Db.env(), Ids.newId()).setTicketId(t.getId()).setActor("Network Monitoring").setAction("LINKED_TO_MAJOR_INCIDENT")
                        .setDetails("Correlated with " + inc.getNumber() + ": " + title));
                if (t.getAffectedDeviceId() != null)
                    db.persist(new MajorIncidentAffected(Db.env(), Ids.newId()).setIncidentId(inc.getId()).setEmployeeId(t.getRequestingEmployeeId()).setDeviceId(t.getAffectedDeviceId()));
            }
            db.flush();
            long people = db.count("select count(distinct t.requestingEmployeeId) from Ticket t where t.environmentId = :env and t.majorIncidentId = :i", "i", inc.getId());
            inc.setAffectedEmployees((int) Math.max(inc.getAffectedEmployees(), people));
            if (!tickets.isEmpty())
                db.persist(new MajorIncidentUpdate(Db.env(), Ids.newId()).setIncidentId(inc.getId()).setKind("SYSTEM").setAuthorName("Network Monitoring")
                        .setBody((existing != null ? "Linked" : "Opened from monitoring alerts. Correlated") + " " + tickets.size() + " report(s) ("
                                + tickets.stream().map(Ticket::getNumber).collect(Collectors.joining(", ")) + ") with the failing resource.")
                        .setCreatedAt(now));
            audit.log(actor, existing != null ? "MAJOR_INCIDENT_LINK" : "MAJOR_INCIDENT_START", "MajorIncident", inc.getId(),
                    inc.getNumber() + " (monitoring): " + tickets.size() + " ticket(s)");
            return inc;
        });
    }
}
