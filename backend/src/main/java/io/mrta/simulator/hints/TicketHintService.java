package io.mrta.simulator.hints;

import static io.mrta.simulator.hints.HintBody.a;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.common.ids.Ids;
import io.mrta.simulator.common.org.Catalogs;
import io.mrta.simulator.common.org.Org;
import io.mrta.simulator.common.tenancy.Db;
import io.mrta.simulator.common.text.LegacyFormat;
import io.mrta.simulator.devices.DeviceOps;
import io.mrta.simulator.devices.DeviceService;
import io.mrta.simulator.domain.model.Asset;
import io.mrta.simulator.domain.model.Department;
import io.mrta.simulator.domain.model.Device;
import io.mrta.simulator.domain.model.DeviceDriver;
import io.mrta.simulator.domain.model.Employee;
import io.mrta.simulator.domain.model.FileShare;
import io.mrta.simulator.domain.model.FirewallRule;
import io.mrta.simulator.domain.model.HintReveal;
import io.mrta.simulator.domain.model.License;
import io.mrta.simulator.domain.model.OrganizationalUnit;
import io.mrta.simulator.domain.model.Printer;
import io.mrta.simulator.domain.model.SecurityGroup;
import io.mrta.simulator.domain.model.SignInLog;
import io.mrta.simulator.domain.model.SoftwareCatalogApp;
import io.mrta.simulator.domain.model.SoftwareInstallation;
import io.mrta.simulator.domain.model.Ticket;
import io.mrta.simulator.domain.model.TicketActivity;
import io.mrta.simulator.knowledge.KnowledgeArticle;
import io.mrta.simulator.onboarding.OnboardingStatusService;
import io.mrta.simulator.organization.OrganizationService;
import io.mrta.simulator.scenarios.ScenarioSupport;
import io.mrta.simulator.shares.ShareAccessService;
import io.mrta.simulator.simaudit.SimAuditService;
import io.mrta.simulator.simidentity.SimActor;
import io.mrta.simulator.tickets.ResolutionValidator;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.function.Function;
import java.util.stream.Collectors;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * Port of ticketHintService.ts: three-level hints built from the ticket's scenario guide or its resolution check and
 * the live state of the resources it names, plus server-side reveal tracking (only revealed levels leave the server).
 */
@Service
public class TicketHintService {

    static final String RESOLVE_STEP = "No need to click Resolve: within seconds of the fix the ticket moves to Resolved on its own (with a work note listing what passed), then closes automatically 60 seconds later if the fix holds.";
    static final String MANUAL_RESOLVE_STEP = "This ticket was created manually and has no automated check — set it to Resolved yourself once the work is done.";
    static final String SECONDARY_ID = "secondary_admin_error";

    static final HintBody.Tool ADUC = ShareHints.ADUC;
    static final HintBody.Tool RDP = ShareHints.RDP;
    static final HintBody.Tool INTUNE = new HintBody.Tool("intune", "Microsoft Intune Admin Center");
    static final HintBody.Tool ENTRA = new HintBody.Tool("entra-id", "Microsoft Entra Admin Center");
    static final HintBody.Tool ASSETS = new HintBody.Tool("asset-management", "IT Asset Management");
    static final HintBody.Tool PRINTERS = new HintBody.Tool("printer-management", "Printer Management");
    static final HintBody.Tool POWERSHELL = ShareHints.POWERSHELL;
    static final HintBody.Tool DIRECTORY = new HintBody.Tool("employee-directory", "Employee Directory");
    static final HintBody.Tool KB = new HintBody.Tool("knowledge-base", "IT Knowledge Base");
    static final HintBody.Tool NETWORK = new HintBody.Tool("network-admin", "Network Administration");

    static final Map<Integer, List<String>> HINT_LEVEL_FIELDS = Map.of(1, List.of("direction"), 2, List.of("rootCause", "affected", "tool", "diagnosis"), 3,
            List.of("fix", "powershell", "verify", "kbArticle", "note"));

    private final Db db;
    private final Catalogs catalogs;
    private final ScenarioSupport support;
    private final ResolutionValidator validator;
    private final ShareHints shareHints;
    private final ShareAccessService access;
    private final DeviceService devices;
    private final DeviceOps ops;
    private final OrganizationService organizations;
    private final SimAuditService audit;
    private final ObjectMapper mapper;

    public TicketHintService(Db db, Catalogs catalogs, ScenarioSupport support, ResolutionValidator validator, ShareHints shareHints, ShareAccessService access,
            DeviceService devices, DeviceOps ops, OrganizationService organizations, SimAuditService audit, ObjectMapper mapper) {
        this.db = db;
        this.catalogs = catalogs;
        this.support = support;
        this.validator = validator;
        this.shareHints = shareHints;
        this.access = access;
        this.devices = devices;
        this.ops = ops;
        this.organizations = organizations;
        this.audit = audit;
        this.mapper = mapper;
    }

    private Org org() {
        return new Org(organizations.load());
    }

    private static String arg(List<String> args, int i) {
        return args.size() > i ? args.get(i) : null;
    }

    private static boolean truthy(String s) {
        return s != null && !s.isEmpty();
    }

    private <T> T require(Class<T> type, String id) {
        T row = id == null ? null : db.find(type, id);
        if (row == null) throw ApiException.status(404, "No " + type.getSimpleName() + " found");
        return row;
    }

    private JsonNode scenarioMeta(String id) {
        if (id == null) return null;
        for (JsonNode s : catalogs.current().path("scenarios")) if (s.path("id").asString().equals(id)) return s;
        return null;
    }

    private JsonNode spec(String id) {
        if (id == null) return null;
        for (JsonNode s : catalogs.current().path("scenarioSpecs")) if (s.path("id").asString().equals(id)) return s;
        return null;
    }

    // ── assembling ──

    /** The full hints for a ticket (all three levels); callers redact before sending. */
    @Transactional(readOnly = true)
    public ObjectNode getTicketHints(String ticketId) {
        Ticket ticket = require(Ticket.class, ticketId);
        Employee requester = require(Employee.class, ticket.getRequestingEmployeeId());
        HintBody.Affected who = a("Requester", requester.getDisplayName() + " (" + requester.getUsername() + ")");
        HintBody body;
        HintBody owned = truthy(ticket.getScenarioDataJson()) ? ownedGuide(ticket.getScenarioId(), ticket.getScenarioDataJson()) : null;
        if (owned != null) {
            body = owned;
        } else if (truthy(ticket.getResolutionCheck())) {
            List<HintBody> parts = new ArrayList<>();
            List<ResolutionValidator.Part> conditions = ResolutionValidator.splitCheck(ticket.getResolutionCheck());
            // A compromised account is one incident with one playbook; likewise a disabled service is one fix.
            var revoke = conditions.stream().filter(c -> c.kind().equals("sessions_revoked")).findFirst().orElse(null);
            var disabled = conditions.stream().filter(c -> c.kind().equals("service_not_disabled")).findFirst().orElse(null);
            if (revoke != null) parts.add(compromisedAccountHints(arg(revoke.args(), 0)));
            else if (disabled != null) parts.add(disabledServiceHints(arg(disabled.args(), 0), arg(disabled.args(), 1), who));
            else for (var c : conditions) parts.add(hintsForCondition(c.kind(), c.args(), ticket, who));
            body = mergeBodies(parts);
            JsonNode scenario = scenarioMeta(ticket.getScenarioId());
            if (scenario != null) {
                body.scenario = scenario.path("title").asString();
                if (parts.size() > 1) body.rootCause = scenario.path("rootCause").asString() + " " + body.rootCause;
            }
        } else {
            Device d = ticket.getAffectedDeviceId() == null ? null : db.find(Device.class, ticket.getAffectedDeviceId());
            body = judgmentCallHints(ticket.getCategory(), ticket.getSubcategory(), requester, d != null ? d.getHostname() : null);
        }

        var check = validator.validateResolution(ticket.getResolutionCheck());
        if (!check.automated()) body.verify = body.verify.stream().map(v -> v.equals(RESOLVE_STEP) ? MANUAL_RESOLVE_STEP : v).collect(Collectors.toCollection(ArrayList::new));
        String title = body.kbTitle != null ? body.kbTitle : articleTitleForScenario(ticket.getScenarioId());
        KnowledgeArticle article = title == null ? null
                : db.first("from KnowledgeArticle k where k.environmentId = :env and k.title = :t order by k.createdAt, k.id", KnowledgeArticle.class, "t", title).orElse(null);

        ObjectNode out = mapper.createObjectNode();
        out.put("ticketNumber", ticket.getNumber());
        out.put("scenario", body.scenario);
        out.put("automatedCheck", truthy(ticket.getResolutionCheck()));
        out.put("checkSatisfied", truthy(ticket.getResolutionCheck()) && check.ok());
        out.put("direction", body.direction);
        out.put("rootCause", body.rootCause);
        ArrayNode affected = out.putArray("affected");
        body.affected.forEach(x -> affected.addObject().put("label", x.label()).put("value", x.value()));
        out.putObject("tool").put("appId", body.tool.appId()).put("name", body.tool.name());
        strings(out.putArray("diagnosis"), body.diagnosis);
        strings(out.putArray("fix"), body.fix);
        strings(out.putArray("powershell"), body.powershell);
        strings(out.putArray("verify"), body.verify);
        if (article == null) out.putNull("kbArticle");
        else out.putObject("kbArticle").put("id", article.getId()).put("articleId", article.getArticleId()).put("title", article.getTitle());
        if (body.note != null) out.put("note", body.note);
        return out;
    }

    private static void strings(ArrayNode arr, List<String> values) {
        values.forEach(arr::add);
    }

    private String articleTitleForScenario(String scenarioId) {
        if (scenarioId == null) return null;
        JsonNode t = catalogs.current().path("scenarioArticles").path(scenarioId);
        return t.isString() ? t.asString() : null;
    }

    /** A scenario's own guide (factory scenarios and admin-mistake follow-ups), filled with the ticket's data. */
    private HintBody ownedGuide(String scenarioId, String dataJson) {
        JsonNode meta = scenarioMeta(scenarioId);
        if (meta == null) return null;
        Map<String, String> data = new LinkedHashMap<>();
        JsonNode raw = mapper.readTree(dataJson);
        raw.properties().forEach(e -> data.put(e.getKey(), e.getValue().isString() ? e.getValue().asString() : e.getValue().isNumber() ? LegacyFormat.jsNumber(e.getValue().asDouble())
                : e.getValue().toString()));
        HintBody b;
        if (SECONDARY_ID.equals(scenarioId)) {
            if (!data.containsKey("guideJson")) return null;
            JsonNode g = mapper.readTree(data.get("guideJson"));
            b = new HintBody();
            b.direction = g.path("direction").asString();
            b.rootCause = g.path("rootCause").asString();
            for (JsonNode x : g.path("affected")) b.affected.add(a(x.path("label").asString(), x.path("value").asString()));
            b.tool = new HintBody.Tool(g.path("tool").path("appId").asString(), g.path("tool").path("name").asString());
            g.path("diagnosis").forEach(x -> b.diagnosis.add(x.asString()));
            g.path("fix").forEach(x -> b.fix.add(x.asString()));
            g.path("powershell").forEach(x -> b.powershell.add(x.asString()));
            g.path("verify").forEach(x -> b.verify.add(x.asString()));
            b.note = g.hasNonNull("note") ? g.path("note").asString() : null;
            b.kbTitle = g.hasNonNull("kbTitle") ? g.path("kbTitle").asString() : null;
        } else {
            JsonNode spec = spec(scenarioId);
            if (spec == null) return incidentGuide(scenarioId, meta, data);
            JsonNode g = spec.path("guide");
            Function<String, String> f = t -> support.fill(t, data);
            b = new HintBody();
            b.direction = f.apply(g.path("direction").asString());
            b.rootCause = f.apply(spec.path("rootCause").asString());
            b.affected.add(a("Requester", data.get("name") + " (" + data.get("username") + ")"));
            if (truthy(data.get("host"))) b.affected.add(a("Computer", data.get("host")));
            for (JsonNode x : g.path("affected")) b.affected.add(a(x.path("label").asString(), f.apply(x.path("value").asString())));
            JsonNode tool = catalogs.current().path("toolApps").path(g.path("tool").asString());
            b.tool = new HintBody.Tool(tool.path("appId").asString(), tool.path("name").asString());
            g.path("diagnosis").forEach(x -> b.diagnosis.add(f.apply(x.asString())));
            g.path("fix").forEach(x -> b.fix.add(f.apply(x.asString())));
            g.path("powershell").forEach(x -> b.powershell.add(f.apply(x.asString())));
            g.path("verify").forEach(x -> b.verify.add(f.apply(x.asString())));
            b.kbTitle = g.hasNonNull("kbTitle") ? g.path("kbTitle").asString() : null;
            b.note = truthy(g.path("note").asString(null)) ? f.apply(g.path("note").asString()) : null;
        }
        b.scenario = meta.path("title").asString();
        b.verify.add(RESOLVE_STEP);
        return b;
    }

    /** incidents.ts incidentGuide: a major incident's reporter ticket, filled from its template. */
    private HintBody incidentGuide(String scenarioId, JsonNode meta, Map<String, String> data) {
        JsonNode t = null;
        for (JsonNode x : catalogs.current().path("incidents").path("templates")) if (x.path("id").asString().equals(scenarioId)) t = x;
        if (t == null) return null;
        Function<String, String> f = s -> support.fill(s, data);
        HintBody b = new HintBody();
        b.direction = "Don't fix this one computer at a time. Check Service Desk > Major Incidents (" + data.get("incidentNumber")
                + ") and look for what affected people have in common.";
        b.rootCause = t.path("rootCause").asString();
        b.affected.add(a("Requester", data.get("name") + " (" + data.get("username") + ")"));
        b.affected.add(a("Major incident", data.get("incidentNumber")));
        if (truthy(data.get("host"))) b.affected.add(a("Computer", data.get("host")));
        JsonNode tool = catalogs.current().path("toolApps").path("network");
        b.tool = new HintBody.Tool(tool.path("appId").asString(), tool.path("name").asString());
        t.path("diagnosis").forEach(x -> b.diagnosis.add(f.apply(x.asString())));
        t.path("fix").forEach(x -> b.fix.add(f.apply(x.asString())));
        if (truthy(data.get("extraFix"))) b.fix.add("This ticket also has its own problem on " + data.get("host") + ": " + data.get("extraFix"));
        t.path("powershell").forEach(x -> b.powershell.add(f.apply(x.asString())));
        t.path("verify").forEach(x -> b.verify.add(f.apply(x.asString())));
        b.scenario = meta.path("title").asString();
        b.verify.add(RESOLVE_STEP);
        return b;
    }

    /** Multi-step tickets: one body per condition, merged in order with duplicates removed. */
    static HintBody mergeBodies(List<HintBody> parts) {
        if (parts.size() == 1) return parts.get(0);
        HintBody first = parts.get(0);
        HintBody m = new HintBody();
        m.scenario = first.scenario;
        m.direction = first.direction + " There is more than one thing wrong — fixing one problem won't close this ticket on its own.";
        m.rootCause = parts.stream().map(p -> p.rootCause).collect(Collectors.joining(" "));
        Map<String, HintBody.Affected> affected = new LinkedHashMap<>();
        parts.forEach(p -> p.affected.forEach(x -> affected.putIfAbsent(x.label() + ":" + x.value(), x)));
        m.affected = new ArrayList<>(affected.values());
        m.tool = first.tool;
        m.diagnosis = uniq(parts.stream().flatMap(p -> p.diagnosis.stream()).toList());
        for (int i = 0; i < parts.size(); i++) {
            List<String> fix = parts.get(i).fix;
            for (int j = 0; j < fix.size(); j++) m.fix.add(j == 0 ? "Step " + (i + 1) + " — " + fix.get(j) : fix.get(j));
        }
        m.powershell = uniq(parts.stream().flatMap(p -> p.powershell.stream()).toList());
        m.verify = uniq(parts.stream().flatMap(p -> p.verify.stream().filter(v -> !v.equals(RESOLVE_STEP))).toList());
        m.verify.add(RESOLVE_STEP);
        String note = parts.stream().map(p -> p.note).filter(TicketHintService::truthy).collect(Collectors.joining(" "));
        m.note = note.isEmpty() ? null : note;
        m.kbTitle = first.kbTitle;
        return m;
    }

    private static List<String> uniq(List<String> items) {
        return new ArrayList<>(new LinkedHashSet<>(items));
    }

    private HintBody hintsForCondition(String kind, List<String> args, Ticket ticket, HintBody.Affected who) {
        String a0 = arg(args, 0);
        String a1 = arg(args, 1);
        return switch (kind) {
            case "account_unlocked" -> accountHints(a0, ticket.getSubcategory());
            case "password_reset" -> passwordResetHints(a0);
            case "entra_signin_allowed" -> entraSigninHints(a0);
            case "device_online" -> deviceOnlineHints(a0, who);
            case "dns_correct" -> dnsHints(a0, who);
            case "service_running" -> serviceHints(a0, a1, who);
            case "device_compliant" -> complianceHints(a0, who);
            case "asset_assigned" -> assetHints(a0, ticket.getAffectedAssetId() == null ? null : db.find(Asset.class, ticket.getAffectedAssetId()));
            case "printer_online" -> printerHints(a0, who);
            case "domain_joined" -> domainHints(a0, who);
            case "local_user_enabled" -> localUserHints(a0, a1, who);
            case "firewall_rule_disabled" -> firewallHints(a0, String.join(":", args.subList(Math.min(1, args.size()), args.size())), who);
            case "software_installed" -> softwareHints(a0, a1);
            case "share_access" -> shareHints(a0, a1, arg(args, 2));
            case "bitlocker_key_rotated" -> bitlockerRotationHints(a0, a1, who);
            case "updates_installed" -> windowsUpdateHints(a0, who);
            case "account_not_expired" -> accountExpiredHints(a0);
            case "sessions_revoked" -> compromisedAccountHints(a0);
            case "entra_device_enabled" -> entraDeviceHints(a0, who);
            case "system_files_healthy" -> systemFilesHints(a0, who);
            case "driver_ok" -> driverHints(a0, who);
            case "usb_storage_enabled" -> usbStorageHints(a0, who);
            case "service_not_disabled" -> disabledServiceHints(a0, a1, who);
            case "onboarded" -> onboardingHints(a0, a1, arg(args, 2), arg(args, 3));
            default -> {
                HintBody shared = shareHints.conditionHints(kind, args, RESOLVE_STEP);
                if (shared == null) throw ApiException.status(500, "No hint builder for resolution check \"" + kind + "\".");
                yield shared;
            }
        };
    }

    // ── per-condition builders ──

    private String ouPath(Employee e) {
        OrganizationalUnit ou = e.getOrganizationalUnitId() == null ? null : db.find(OrganizationalUnit.class, e.getOrganizationalUnitId());
        return ou != null ? ou.getPath() : "(no OU)";
    }

    private static String userLabel(Employee e) {
        return e.getDisplayName() + " (" + e.getUsername() + ")";
    }

    private String assignedName(Device d) {
        Employee e = d.getAssignedEmployeeId() == null ? null : db.find(Employee.class, d.getAssignedEmployeeId());
        return e == null ? null : e.getDisplayName();
    }

    private List<HintBody.Affected> deviceAffected(Device d, HintBody.Affected who) {
        String assigned = assignedName(d);
        return List.of(a("Device", d.getHostname() + (truthy(d.getIpAddress()) ? " (" + d.getIpAddress() + ")" : "")), a("Assigned to", assigned != null ? assigned : "Unassigned"),
                who);
    }

    private static List<HintBody.Affected> plus(List<HintBody.Affected> base, HintBody.Affected... more) {
        List<HintBody.Affected> out = new ArrayList<>(base);
        out.addAll(List.of(more));
        return out;
    }

    private static List<String> cat(List<String> a, String... more) {
        List<String> out = new ArrayList<>(a);
        out.addAll(List.of(more));
        return out;
    }

    private static List<String> connectSteps(String hostname) {
        return List.of("Open " + RDP.name() + ", type \"" + hostname
                + "\" in the Computer name box, and click it to connect (or open the device in Intune and click \"Remote Desktop\"). The tools below are in the remote computer's Start menu.");
    }

    private io.mrta.simulator.domain.model.DeviceService service(String deviceId, String name) {
        return db.first("from DeviceService s where s.environmentId = :env and s.deviceId = :d and s.serviceName = :n", io.mrta.simulator.domain.model.DeviceService.class, "d",
                deviceId, "n", name).orElse(null);
    }

    private HintBody passwordResetHints(String employeeId) {
        Employee e = require(Employee.class, employeeId);
        return HintBody.of("Password reset", "The account itself is fine — the employee simply doesn't know their password. This is a credential reset on their AD account.",
                e.getDisplayName() + " forgot their AD password; it was last set " + LegacyFormat.localeString(e.getAdPasswordLastSet()) + ".",
                List.of(a("User", userLabel(e)), a("OU", ouPath(e))), ADUC,
                List.of("Open " + ADUC.name() + " and search for \"" + e.getUsername() + "\" on the Organizational Units tab (or use " + DIRECTORY.name() + ").",
                        "Open " + e.getDisplayName() + "'s \"Active Directory\" tab and note \"Password last set\"."),
                List.of("Click \"Reset Password\" at the top of " + e.getDisplayName()
                        + "'s page and set a temporary password that meets the policy (8+ characters with upper, lower, number and special character). The employee changes it at next logon."),
                List.of("Get-ADUser -Identity " + e.getUsername()), List.of("\"Password last set\" now shows today's date and time.", RESOLVE_STEP))
                .note("Password resets are done from the account page; this simulator has no Set-ADAccountPassword cmdlet.");
    }

    private HintBody entraSigninHints(String employeeId) {
        Employee e = require(Employee.class, employeeId);
        return HintBody.of("Entra sign-in blocked",
                "On-premises AD is fine — the block is in the cloud identity. Look at the user's sign-in state in Entra ID and their recent sign-in logs.",
                e.getDisplayName() + "'s Entra sign-in is " + (e.isEntraSignInBlocked() ? "blocked" : "allowed")
                        + " (Conditional Access). Security confirmed the flagged sign-in was legitimate.",
                List.of(a("User", userLabel(e)), a("Sign-in status", e.isEntraSignInBlocked() ? "Blocked" : "Allowed")), ENTRA,
                List.of("Open " + ENTRA.name() + " > Sign-in logs and filter for " + e.getDisplayName() + " — the latest failure reads \"Sign-in blocked by Conditional Access\".",
                        "Open " + ENTRA.name() + " > Users, select " + e.getDisplayName() + ", and open the \"Entra ID\" tab — \"Conditional Access\" shows Blocked."),
                List.of("On " + e.getDisplayName() + "'s \"Entra ID\" tab, click \"Unblock Sign-in\"."), List.of("Get-MgUser " + e.getUsername()),
                List.of("The \"Entra ID\" tab shows sign-in allowed / not blocked.", RESOLVE_STEP));
    }

    private HintBody softwareHints(String deviceId, String appId) {
        Device d = require(Device.class, deviceId);
        SoftwareCatalogApp app = require(SoftwareCatalogApp.class, appId);
        SoftwareInstallation install = db.first("from SoftwareInstallation i where i.environmentId = :env and i.deviceId = :d and i.appName = :n order by i.id",
                SoftwareInstallation.class, "d", deviceId, "n", app.getName()).orElse(null);
        Employee user = d.getAssignedEmployeeId() == null ? null : db.find(Employee.class, d.getAssignedEmployeeId());
        String sku = app.getRequiredLicenseSku();
        String groupName = app.getRequiredGroupName();
        boolean hasLicense = !truthy(sku) || user != null && db.count("select count(a) from LicenseAssignment a, License l where a.environmentId = :env and l.environmentId = :env"
                + " and l.id = a.licenseId and a.employeeId = :e and l.skuName = :s", "e", user.getId(), "s", sku) > 0;
        boolean inGroup = !truthy(groupName) || user != null && db.count("select count(m) from GroupMembership m, SecurityGroup g where m.environmentId = :env"
                + " and g.environmentId = :env and g.id = m.groupId and m.employeeId = :e and g.name = :n", "e", user.getId(), "n", groupName) > 0;
        String userName = user == null ? "undefined" : user.getDisplayName();
        List<String> fix = new ArrayList<>();
        if (truthy(sku) && !hasLicense) {
            fix.add("Open " + DIRECTORY.name() + ", select " + userName + ", open the \"Entra ID\" tab, and under \"Assigned licenses\" assign \"" + sku + "\".");
        }
        if (truthy(groupName) && !inGroup) {
            fix.add("Open " + ADUC.name() + " > Security Groups, select \"" + groupName + "\", and add " + userName + " as a member (or run the Add-ADGroupMember command below).");
        }
        fix.add("Open " + INTUNE.name() + " > Devices, open " + d.getHostname() + ", click \"Deploy app\", choose \"" + app.getName() + "\", and click Deploy.");
        fix.add("If Intune reports Failed with a transient error, click Deploy again — only the exact app on " + d.getHostname() + " counts.");
        String requirement = truthy(sku) ? sku + " license (" + (hasLicense ? "assigned" : "missing") + ")"
                : truthy(groupName) ? groupName + " membership (" + (inGroup ? "present" : "missing") + ")" : "none";
        List<String> diagnosis = new ArrayList<>(List.of("Open " + INTUNE.name() + " > Devices, search \"" + d.getHostname() + "\", and check its installed apps list for " + app.getName() + "."));
        if (truthy(sku)) diagnosis.add("In " + DIRECTORY.name() + ", open " + userName + "'s \"Entra ID\" tab and check \"Assigned licenses\" for " + sku + ".");
        if (truthy(groupName)) diagnosis.add("Run Get-ADGroupMember -Identity \"" + groupName + "\" to see whether " + (user == null ? "undefined" : user.getUsername()) + " is a member.");
        String state = install == null ? "not installed"
                : install.getStatus() + (truthy(install.getErrorMessage()) ? " (" + install.getErrorMessage() + ")" : "");
        return HintBody.of("Software installation",
                truthy(sku) || truthy(groupName)
                        ? "Deploying straight away will fail — this app has a prerequisite on the user's account. Check the catalog entry's requirement first, then deploy through device management."
                        : install != null && "FAILED".equals(install.getStatus())
                                ? "The app was already pushed once and failed. Look at the deployment status on the device in the device management console."
                                : "This is a software deployment request. The device management console can push catalog apps to a specific computer.",
                app.getName() + " " + app.getVersion() + " is " + state + " on " + d.getHostname() + ". Prerequisite: " + requirement + ".",
                List.of(a("Application", app.getName() + " " + app.getVersion()), a("Target device", d.getHostname()), a("Primary user", user != null ? userLabel(user) : "None"),
                        a("Prerequisite", requirement)),
                INTUNE, diagnosis, fix,
                truthy(groupName) && !inGroup && user != null
                        ? List.of("Get-ADGroupMember -Identity \"" + groupName + "\"", "Add-ADGroupMember -Identity \"" + groupName + "\" -Members " + user.getUsername())
                        : List.of(),
                List.of("Intune shows " + app.getName() + " as SUCCEEDED in " + d.getHostname() + "'s installed apps.", RESOLVE_STEP))
                .note("Deploying the wrong app, or the right app to a different computer, does not satisfy this ticket.");
    }

    private HintBody shareHints(String employeeId, String shareId, String level) {
        Employee e = require(Employee.class, employeeId);
        FileShare share = require(FileShare.class, shareId);
        var eff = access.effectiveShareAccess(employeeId, shareId);
        SecurityGroup group = access.approvedGroupFor(shareId, level);
        boolean denied = !eff.deniedBy().isEmpty();
        String denyGroup = catalogs.current().path("reference").path("denyGroup").asString();
        String label = ShareHints.label(level);
        List<String> fix = denied
                ? List.of("Open " + ADUC.name() + " > Security Groups, select \"" + denyGroup + "\", and click Remove next to " + e.getDisplayName()
                        + ". A deny entry always beats an allow, so adding more groups won't help.",
                        e.getDisplayName() + "'s department group already grants " + label + " through nesting — once the deny is gone, nothing else is needed.")
                : List.of("Open " + ADUC.name() + " > Security Groups, select \"" + (group != null ? group.getName() : "FS-" + share.getName() + "-" + ("READ".equals(level) ? "Read" : "Modify"))
                        + "\", and add " + e.getDisplayName() + " as a member.",
                        "Don't use a broader group (Modify for a Read request, or IT-SystemAdmins) — more access than requested fails the check.");
        return HintBody.of(denied ? "Explicit deny on a file share" : "File share access request",
                denied ? "The user's group memberships look like they should grant access, yet access is denied. Something is overriding the allow — compare the share's NTFS entries with every group the user is in."
                        : "Share access here is granted through security groups, never per user. Find which group grants the requested level on that share.",
                denied ? e.getDisplayName() + " is a member of " + eff.deniedBy().stream().map(ShareAccessService.Denied::group).collect(Collectors.joining(", ")) + ", which has an NTFS DENY on "
                        + share.getUncPath() + "."
                        : e.getDisplayName() + "'s effective access to " + share.getUncPath() + " is " + ShareHints.label(eff.level()) + "; the request is for " + label + ".",
                List.of(a("User", userLabel(e)), a("Share", share.getUncPath()), a("Requested", label), a("Current effective access", ShareHints.label(eff.level())),
                        a(denied ? "Blocking group" : "Approved group", denied ? denyGroup : group != null ? group.getName() : "—")),
                NETWORK,
                List.of("Open " + NETWORK.name() + " > File Shares and select \"" + share.getName() + "\" to see its share and NTFS permissions.",
                        "Use \"Check effective access\" with " + e.getDisplayName() + " — it shows the effective level and which groups grant or deny it."),
                fix,
                denied ? List.of("Get-ADGroupMember -Identity \"" + denyGroup + "\"", "Remove-ADGroupMember -Identity \"" + denyGroup + "\" -Members " + e.getUsername())
                        : group != null ? List.of("Get-ADGroupMember -Identity \"" + group.getName() + "\"", "Add-ADGroupMember -Identity \"" + group.getName() + "\" -Members " + e.getUsername())
                                : List.of(),
                List.of("\"Check effective access\" for " + e.getDisplayName() + " on " + share.getName() + " shows exactly " + label + ".", RESOLVE_STEP))
                .kb("Restoring access to a shared network drive");
    }

    private HintBody bitlockerRotationHints(String deviceId, String suffix, HintBody.Affected who) {
        Device d = require(Device.class, deviceId);
        String key = d.getBitlockerRecoveryKey();
        return HintBody.of("Rotate a disclosed BitLocker recovery key",
                "The device works again — the remaining task is security hygiene. A recovery key that has been read out loud must not stay valid.",
                d.getHostname() + "'s current BitLocker recovery key " + (key != null && key.endsWith(suffix) ? "still ends …" + suffix + " (the disclosed key)" : "has already been rotated") + ".",
                deviceAffected(d, who), INTUNE,
                List.of("Open " + INTUNE.name() + " > Devices, open " + d.getHostname() + ", and reveal the BitLocker recovery key — it ends …" + suffix + "."),
                List.of("Click \"Rotate BitLocker Key\" on " + d.getHostname() + "'s device page."), List.of("Connect-Computer " + d.getHostname(), "Get-BitLockerVolume"),
                List.of("The recovery key shown in Intune no longer ends …" + suffix + ".", RESOLVE_STEP));
    }

    private HintBody accountHints(String employeeId, String subcategory) {
        Employee e = require(Employee.class, employeeId);
        boolean disabledCase = "Disabled Account".equals(subcategory) || (!e.isAdEnabled() && !e.isAdLockedOut());
        String ou = ouPath(e);
        List<String> findUser = List.of("Open " + ADUC.name() + ".",
                "Type \"" + e.getUsername() + "\" (or \"" + e.getDisplayName() + "\") into the search bar at the top of the Organizational Units tab — or browse the tree to " + ou + ".",
                "Click " + e.getDisplayName() + " in the results and open the \"Active Directory\" tab.");
        if (disabledCase) {
            return HintBody.of("Disabled Active Directory account",
                    "The user can't sign in anywhere, but nothing is wrong with their PC. Look at the state of their identity in on-premises Active Directory.",
                    e.getDisplayName() + "'s AD account was disabled (e.g. during leave) and never re-enabled. AD is the source of authority, so Entra ID mirrors the disabled state.",
                    List.of(a("User", userLabel(e)), a("OU", ou)), ADUC,
                    cat(findUser, "Check \"Account status\" — it shows Disabled (Lockout status is not the problem here)."),
                    List.of("Click \"Enable Account\" at the top of " + e.getDisplayName() + "'s page. The change syncs to Entra ID automatically (AD → Entra sync rule).",
                            "Optionally confirm on the \"Entra ID\" tab that sign-in status now reads enabled."),
                    List.of("Get-ADUser -Identity " + e.getUsername(), "Enable-ADAccount -Identity " + e.getUsername(), "# or: Set-ADUser -Identity " + e.getUsername() + " -Enabled $true"),
                    List.of("\"Account status\" shows Enabled, or Get-ADUser -Identity " + e.getUsername() + " shows Enabled : true.",
                            "net user " + e.getUsername() + " (Command Prompt) shows \"Account active  Yes\".", RESOLVE_STEP));
        }
        return HintBody.of("Active Directory account lockout",
                "This is an identity problem, not a device problem. Repeated failed sign-ins have changed the state of the user's on-premises AD account — start there before touching their PC.",
                e.getDisplayName() + "'s AD account is locked out after " + (e.getAdBadPasswordCount() != 0 ? String.valueOf(e.getAdBadPasswordCount()) : "several")
                        + " failed sign-in attempts. Lockout is evaluated on-prem and does not sync to Entra ID.",
                List.of(a("User", userLabel(e)), a("OU", ou)), ADUC,
                cat(findUser, "Confirm \"Lockout status\" shows Locked out, note the \"Bad password count\", and confirm \"Account status\" is still Enabled (so it's a lockout, not a disabled account)."),
                List.of("Click \"Unlock Account\" at the top of " + e.getDisplayName() + "'s page (the button only appears while the account is locked).",
                        "If the user has forgotten their password, also click \"Reset Password\" — otherwise they'll just lock themselves out again."),
                List.of("Get-ADUser -Identity " + e.getUsername() + " -Properties LockedOut", "Unlock-ADAccount -Identity " + e.getUsername()),
                List.of("Get-ADUser -Identity " + e.getUsername() + " -Properties LockedOut shows LockedOut : false, and the \"Unlock Account\" button is gone from the user's page.",
                        "Ask the user to sign in again; net user " + e.getUsername() + " should show \"Account locked  No\".", RESOLVE_STEP))
                .kb("Unlocking an Active Directory account locked out due to failed logons");
    }

    private HintBody deviceOnlineHints(String deviceId, HintBody.Affected who) {
        Device d = require(Device.class, deviceId);
        return HintBody.of("Device offline — network adapters disabled",
                "The device can't reach anything, including the internet, and a restart didn't help. Look at the device's own network hardware configuration rather than the network infrastructure.",
                "Both network adapters on " + d.getHostname() + " are disabled (Ethernet " + (d.isEthernetEnabled() ? "enabled" : "disabled") + ", Wi-Fi "
                        + (d.isWifiEnabled() ? "enabled" : "disabled") + "), so the device reports OFFLINE.",
                deviceAffected(d, who), RDP,
                cat(connectSteps(d.getHostname()), "Remote Desktop refuses the connection because the computer is offline. Choose \"Open out-of-band console\" on the failure message.",
                        "In the console, open Network Connections from the Start menu: \"Overall status\" shows " + d.getOnlineStatus() + ".",
                        "Open Device Manager: under Network adapters, Ethernet and Wi-Fi show as Disabled."),
                List.of("In Device Manager (or Settings > Network & internet), turn the Ethernet adapter back on (and Wi-Fi if the user needs wireless)."),
                List.of("Connect-Computer " + d.getHostname(), "Get-NetAdapter", "Enable-NetAdapter -Name Ethernet", "Enable-NetAdapter -Name \"Wi-Fi\""),
                List.of("\"Overall status\" in Network Connections reads ONLINE.", "Test-NetConnection " + d.getHostname() + " (or ping " + d.getHostname() + ") succeeds.", RESOLVE_STEP))
                .kb("Resolving \"Network cable unplugged\" when the cable is connected");
    }

    private HintBody dnsHints(String deviceId, HintBody.Affected who) {
        Device d = require(Device.class, deviceId);
        String fs = org().srv("FS01");
        String dns = ResolutionValidator.CORPORATE_DNS;
        return HintBody.of("Incorrect DNS configuration",
                "Internet works but internal names (file shares, intranet) don't resolve. That pattern points at name resolution on the device, not connectivity.",
                d.getHostname() + " is configured to use public DNS servers (" + d.getDnsServers() + ") instead of the corporate DNS servers (" + dns + "), so internal hostnames such as "
                        + fs + " can't be resolved.",
                deviceAffected(d, who), RDP,
                cat(connectSteps(d.getHostname()), "In Network Connections, compare \"DNS servers\" (" + d.getDnsServers() + ") with the corporate standard shown below the field (" + dns + ").",
                        "Optional: in PowerShell, Connect-Computer " + d.getHostname() + " then nslookup " + fs + " — it fails with \"Non-existent domain\"."),
                List.of("In Network Connections, replace the DNS servers value with " + dns + " and click Apply."),
                List.of("Connect-Computer " + d.getHostname(), "Get-NetIPConfiguration", "nslookup " + fs),
                List.of("Get-NetIPConfiguration shows DNSServer " + dns + ".", "nslookup " + fs + " now returns 10.10.2.20.", RESOLVE_STEP))
                .note("This simulator changes DNS servers through Network Connections; there's no Set-DnsClientServerAddress cmdlet.")
                .kb("Correcting incorrect DNS server settings on a workstation");
    }

    private HintBody serviceHints(String deviceId, String serviceName, HintBody.Affected who) {
        Device d = require(Device.class, deviceId);
        var svc = service(deviceId, serviceName);
        String display = svc != null ? svc.getDisplayName() : serviceName;
        boolean spooler = "Spooler".equals(serviceName);
        return HintBody.of("Stopped Windows service (" + display + ")",
                spooler ? "Jobs never leave the user's PC, while the printer itself is fine for everyone else. Look at the Windows component on the workstation that hands jobs to printers."
                        : "Something that depends on a Windows service on " + d.getHostname() + " has stopped working. Check the state of the device's services.",
                "The " + display + " service (" + serviceName + ") on " + d.getHostname() + " is " + (svc != null ? svc.getStatus() : "stopped") + ".",
                plus(deviceAffected(d, who), a("Service", display + " (" + serviceName + ")")), RDP,
                cat(connectSteps(d.getHostname()), "Open Services and find \"" + display + "\" — its status shows " + (svc != null ? svc.getStatus() : "Stopped") + "."),
                List.of("Click \"Start\" next to " + display + " in Services."),
                List.of("Connect-Computer " + d.getHostname(), "Get-Service -Name " + serviceName, "Start-Service -Name " + serviceName),
                List.of("Get-Service -Name " + serviceName + " shows Running (or Services shows Running).", RESOLVE_STEP))
                .kb(spooler ? "Restarting the Print Spooler service to clear a stuck print queue" : "Checking service status and dependencies with Get-Service");
    }

    private HintBody compromisedAccountHints(String employeeId) {
        Employee e = require(Employee.class, employeeId);
        StringBuilder q = new StringBuilder("from SignInLog s where s.environmentId = :env and s.employeeId = :e and s.result = 'Success'");
        List<Object> params = new ArrayList<>(List.of("e", employeeId));
        List<String> names = org().allShortNames();
        for (int i = 0; i < names.size(); i++) {
            q.append(" and not (lower(s.location) like :n").append(i).append(")");
            params.add("n" + i);
            params.add("%" + names.get(i).toLowerCase(Locale.ROOT) + "%");
        }
        q.append(" order by s.timestamp desc, s.id");
        SignInLog risky = db.first(q.toString(), SignInLog.class, params.toArray()).orElse(null);
        List<HintBody.Affected> affected = new ArrayList<>(List.of(a("User", userLabel(e))));
        if (risky != null) affected.add(a("Risky sign-in", risky.getLocation() + " · " + risky.getIpAddress()));
        return HintBody.of("Compromised account (phished password)",
                "Someone else has this user's password and a live session. Containing it takes two things: a credential the attacker doesn't know, and throwing away the session they already hold.",
                e.getDisplayName() + "'s password was phished. A sign-in succeeded from " + (risky != null ? risky.getLocation() + " (" + risky.getIpAddress() + ")" : "an unfamiliar location")
                        + " after repeated failures. Resetting the password alone doesn't end the attacker's existing session; revoking sessions alone leaves them the password.",
                affected, ENTRA,
                List.of(ENTRA.name() + " > Sign-in Logs: filter for " + e.getUsername() + " — failures followed by a success from " + (risky != null ? risky.getLocation() : "abroad")
                        + ", without MFA.", "Open " + e.getDisplayName() + " on the Users tab, \"Entra ID\" tab, to see MFA status and sessions."),
                List.of("Reset " + e.getDisplayName() + "'s password (\"Reset Password\" on their page in " + ADUC.name() + " or " + DIRECTORY.name() + ").",
                        "In " + ENTRA.name() + " > Users > " + e.getDisplayName() + " > \"Entra ID\" tab, click \"Revoke sessions\".",
                        "Optional hardening (not required to close): require MFA registration so a stolen password alone isn't enough next time."),
                List.of("Get-ADUser -Identity " + e.getUsername()),
                List.of("The Entra ID tab shows sessions revoked at a time after the ticket opened, and \"Password last set\" is today.", RESOLVE_STEP));
    }

    private HintBody entraDeviceHints(String deviceId, HintBody.Affected who) {
        Device d = require(Device.class, deviceId);
        String user = assignedName(d);
        String dispatch = ScenarioSupport.lobAppName(db, ScenarioSupport.DISPATCH_APP);
        return HintBody.of("Entra device object disabled",
                "The PC is healthy and compliant in Intune, yet one Conditional Access-protected app rejects it. Look at the device's identity in the cloud directory, not the device itself.",
                d.getHostname() + "'s device object in Entra ID is disabled, so Conditional Access can't treat it as a registered, compliant device.",
                deviceAffected(d, who), ENTRA,
                List.of(ENTRA.name() + " > Devices: find " + d.getHostname() + " — its state shows Disabled.",
                        "Use \"What If\" (bottom of the Enterprise applications tab) with " + (user != null ? user : "the user") + " + " + dispatch + " + " + d.getHostname()
                                + " to see which check fails."),
                List.of("Click \"Enable\" next to " + d.getHostname() + " on the Devices tab."), List.of(),
                List.of("What If for " + dispatch + " on " + d.getHostname() + " now returns Success.", RESOLVE_STEP));
    }

    private HintBody systemFilesHints(String deviceId, HintBody.Affected who) {
        Device d = require(Device.class, deviceId);
        String h = d.getHostname();
        return HintBody.of("Corrupt system files and component store",
                "Several built-in Windows components crash and a cumulative update fails with 0x800f081f. That points at Windows' own files, not at an app or the user's profile.",
                "Protected system files on " + h + " are corrupt, and so is the component store (WinSxS) that SFC repairs them from. Order matters: SFC can't fix anything until DISM has repaired the store.",
                deviceAffected(d, who), POWERSHELL,
                cat(connectSteps(h), "Event Viewer: Application Error 1000 for StartMenuExperienceHost.exe / SystemSettings.exe, and WindowsUpdateClient event 20 with 0x800F081F.",
                        "PowerShell (Connect-Computer " + h + "): sfc /verifyonly reports integrity violations; DISM /Online /Cleanup-Image /ScanHealth says \"The component store is repairable\"."),
                List.of("DISM /Online /Cleanup-Image /RestoreHealth (downloads repair files from Windows Update — the device must be online).",
                        "Then sfc /scannow — it now reports \"found corrupt files and successfully repaired them\"."),
                List.of("Connect-Computer " + h, "DISM /Online /Cleanup-Image /ScanHealth", "DISM /Online /Cleanup-Image /RestoreHealth", "sfc /scannow"),
                List.of("sfc /verifyonly finds no integrity violations and DISM /CheckHealth reports no corruption.",
                        "Optional: Settings > Windows Update now installs the failed cumulative update.", RESOLVE_STEP));
    }

    private HintBody driverHints(String driverId, HintBody.Affected who) {
        DeviceDriver drv = require(DeviceDriver.class, driverId);
        Device d = require(Device.class, drv.getDeviceId());
        String h = d.getHostname();
        String name = drv.getFriendlyName();
        if ("Camera".equals(drv.getDeviceClass())) {
            return HintBody.of("Device can't start (Code 10)",
                    "Apps say there's no camera, but the hardware is present. Device Manager will tell you whether Windows sees it and why it won't start.",
                    name + " on " + h + " reports Code 10 — its driver install is damaged. Disabling and re-enabling doesn't repair an install; removing the device and letting Windows redetect it does.",
                    plus(deviceAffected(d, who), a("Device", name)), RDP,
                    cat(connectSteps(h), "Open Device Manager: " + name + " shows \"This device cannot start. (Code 10)\".", "Event Viewer: Kernel-PnP event 411 for the camera."),
                    List.of("Device Manager: \"Uninstall device\" on " + name + ", then \"Scan for hardware changes\"."),
                    List.of("Connect-Computer " + h, "Get-PnpDevice -Class Camera", "pnputil /remove-device \"" + drv.getInstanceId() + "\"", "pnputil /scan-devices"),
                    List.of("Device Manager shows " + name + " working properly (Get-PnpDevice -Class Camera shows OK).", RESOLVE_STEP));
        }
        return HintBody.of("Driver regression (Code 43)",
                "Something broke overnight without anyone touching the hardware. Find out what changed on the device — the event log and the driver's version history will tell you.",
                name + " on " + h + " was updated to " + drv.getVersion() + ", a release with a known defect (Code 43). "
                        + (truthy(drv.getPreviousVersion()) ? "The previous driver, " + drv.getPreviousVersion() + ", is still available to roll back to." : ""),
                plus(deviceAffected(d, who), a("Device", name + " (" + drv.getVersion() + ")")), RDP,
                cat(connectSteps(h), "Open \"Device Manager\": " + name + " reports Code 43; its driver version is " + drv.getVersion() + " with a known-issue note.",
                        "Event Viewer: Kernel-PnP 400 shows the driver was installed last night; Display 4101 shows it crashing."),
                List.of("Device Manager: \"Roll Back Driver\" on " + name + ".", "Or \"Update driver\" — Windows Update offers a fixed release (31.0.101.5590)."),
                List.of("Connect-Computer " + h, "Get-PnpDevice -Class Display", "pnputil /enum-devices /problem"),
                List.of("Device Manager shows " + name + " working properly.", RESOLVE_STEP));
    }

    private HintBody usbStorageHints(String deviceId, HintBody.Affected who) {
        Device d = require(Device.class, deviceId);
        String h = d.getHostname();
        return HintBody.of("USB storage disabled in the registry",
                "Group Policy isn't involved here — a one-off script changed a driver's start setting on this machine. Device Manager shows which driver; the registry holds the setting.",
                "HKLM\\SYSTEM\\CurrentControlSet\\Services\\USBSTOR\\Start on " + h + " is 4 (disabled), so the USB Mass Storage driver never loads. The default is 3 (load on demand).",
                plus(deviceAffected(d, who), a("Registry value", "HKLM\\SYSTEM\\CurrentControlSet\\Services\\USBSTOR → Start")), RDP,
                cat(connectSteps(h), "Device Manager: \"USB Mass Storage Device (Realtek USB 3.0 Card Reader)\" shows Code 39.",
                        "Registry Editor: HKLM › SYSTEM › CurrentControlSet › Services › USBSTOR — Start = 4."),
                List.of("Registry Editor: set USBSTOR Start to 3."),
                List.of("Connect-Computer " + h, "reg query HKLM\\SYSTEM\\CurrentControlSet\\Services\\USBSTOR /v Start",
                        "reg add HKLM\\SYSTEM\\CurrentControlSet\\Services\\USBSTOR /v Start /t REG_DWORD /d 3 /f"),
                List.of("Device Manager shows the card reader working properly.", RESOLVE_STEP));
    }

    private HintBody disabledServiceHints(String deviceId, String serviceName, HintBody.Affected who) {
        Device d = require(Device.class, deviceId);
        var svc = service(deviceId, serviceName);
        String display = svc != null ? svc.getDisplayName() : serviceName;
        String h = d.getHostname();
        return HintBody.of("Disabled Windows service (" + display + ")",
                "The service is stopped — but try starting it and read the error. A service can be prevented from starting at all.",
                display + " on " + h + " has its startup type set to Disabled (a security mitigation), so it's stopped and Start fails with error 1058.",
                plus(deviceAffected(d, who), a("Service", display + " (" + serviceName + ") — Disabled")), RDP,
                cat(connectSteps(h), "Services: " + display + " shows Stopped, Startup: Disabled. Event 7040 records the change."),
                List.of("Services: change " + display + "'s startup type to Automatic, then Start it."),
                List.of("Connect-Computer " + h, "Get-Service -Name " + serviceName, "Set-Service -Name " + serviceName + " -StartupType Automatic", "Start-Service -Name " + serviceName),
                List.of("Get-Service -Name " + serviceName + " shows Running with StartType Automatic.", RESOLVE_STEP))
                .kb("Spooler".equals(serviceName) ? "Restarting the Print Spooler service to clear a stuck print queue" : null);
    }

    private HintBody onboardingHints(String firstName, String lastName, String departmentId, String licenseId) {
        Department dept = require(Department.class, departmentId);
        License license = require(License.class, licenseId);
        String group = OnboardingStatusService.departmentGroupName(dept.getName());
        String sku = license.getSkuName();
        String username = (firstName.isEmpty() ? "undefined" : firstName.substring(0, 1)) + lastName;
        return HintBody.of("New-hire onboarding (Scenario E)",
                "Nothing is broken — this is provisioning. Identity first (account, OU, group, license), then hardware (laptop), then device management (Intune).",
                firstName + " " + lastName + " doesn't exist yet. The request is only complete when the account is in OU=" + dept.getName() + " and " + group + ", holds " + sku
                        + ", and has an In Use laptop that's enrolled in Intune and domain-joined.",
                List.of(a("New hire", firstName + " " + lastName), a("Department", dept.getName()), a("License", sku)), DIRECTORY,
                List.of("Read the request for the name, title, department and manager.", "In " + ASSETS.name() + ", filter to In Storage laptops to pick one.",
                        "Check " + sku + " has a free seat (Entra ID > Licenses or the onboarding wizard's license list)."),
                List.of(DIRECTORY.name() + " > \"Onboard new hire\": fill in the hire's details, department " + dept.getName() + ", " + sku
                        + ", an In Storage laptop and a computer name, then Start onboarding — each step's result is listed.",
                        "Or by hand: New Employee (department " + dept.getName() + ") → add to " + group + " → assign " + sku
                                + " → check out a laptop in Asset Management → enroll it for the hire in Admin Control Panel > Enroll Device."),
                List.of("Get-ADUser -Identity " + username.toLowerCase(Locale.ROOT) + " -Properties *", "Get-ADGroupMember " + group),
                List.of("The wizard's checklist (or the ticket's resolution preview) shows every step green.", RESOLVE_STEP));
    }

    private HintBody accountExpiredHints(String employeeId) {
        Employee e = require(Employee.class, employeeId);
        String expired = e.getAdAccountExpires() != null ? LegacyFormat.localeDate(e.getAdAccountExpires()) : "a past date";
        String u = e.getUsername();
        return HintBody.of("Expired Active Directory account (contract end date)",
                "The account isn't locked or disabled, yet domain sign-in is refused. Look at the account's own validity dates in on-premises AD.",
                e.getDisplayName() + "'s AD account had an expiration date (" + expired
                        + ") set for the end of their original contract. The contract was extended but the date wasn't. Note: Entra Connect doesn't sync accountExpires, so cloud sign-in may still work — only on-premises sign-in fails.",
                List.of(a("User", userLabel(e)), a("OU", ouPath(e)), a("Account expired", expired)), ADUC,
                List.of("Open " + ADUC.name() + " (or Employee Directory), find " + e.getDisplayName() + " and open the \"Active Directory\" tab.",
                        "\"Account expires\" shows " + expired + " and \"Can sign in\" lists \"the account expired\".", "Command Prompt: net user " + u + " shows \"Account expires\" in the past."),
                List.of("On the \"Active Directory\" tab, set \"Account expires\" to the new contract end date (any future date), or to Never, and save."),
                List.of("Get-ADUser -Identity " + u + " -Properties AccountExpirationDate", "Set-ADAccountExpiration -Identity " + u + " -DateTime 2027-06-30",
                        "# or: Clear-ADAccountExpiration -Identity " + u),
                List.of("net user " + u + " shows a future \"Account expires\" (or Never) and \"Can sign in  Yes\".", RESOLVE_STEP));
    }

    private HintBody windowsUpdateHints(String deviceId, HintBody.Affected who) {
        Device d = require(Device.class, deviceId);
        String h = d.getHostname();
        var svc = service(deviceId, "wuauserv");
        boolean stopped = svc != null && !"Running".equals(svc.getStatus());
        String kbs = ops.missingRequiredUpdates(deviceId).missing().stream().map(u -> u.path("kb").asString()).collect(Collectors.joining(", "));
        List<String> fix = new ArrayList<>();
        if (stopped) fix.add("Start the Windows Update service (wuauserv) on " + h + ": " + RDP.name() + " > Services > Start \"Windows Update\".");
        fix.add("In the remote Settings > Windows Update on " + h + ": \"Check for updates\", then \"Install all\".");
        fix.add("Restart the device (\"Restart now\" on the same page) so the cumulative update finishes installing.");
        return HintBody.of("Windows Update not installing",
                h + " has fallen behind on patches and its own update attempts keep failing. Look at what Windows Update depends on, on the device itself, before trying to install anything.",
                (stopped ? "The Windows Update service (wuauserv) on " + h + " is " + svc.getStatus().toLowerCase(Locale.ROOT) + ", so scans fail with 0x80070422. " : "") + h + " is missing "
                        + (kbs.isEmpty() ? "required updates" : kbs) + ".",
                plus(deviceAffected(d, who), a("Missing updates", kbs.isEmpty() ? "—" : kbs)), RDP,
                List.of("Connect to " + h + " in " + RDP.name() + ", open Settings from its Start menu, and go to Windows Update — \"Check for updates\" fails with error 0x80070422.",
                        "In " + RDP.name() + " connected to " + h + ", Services shows Windows Update (wuauserv) " + (svc != null ? svc.getStatus() : "Stopped") + "."),
                fix, List.of("Connect-Computer " + h, "Start-Service -Name wuauserv", "Get-WindowsUpdate", "Install-WindowsUpdate -AcceptAll", "Restart-Computer"),
                List.of("The remote computer's Settings > Windows Update shows \"You're up to date\" and the update history lists the October cumulative update.", RESOLVE_STEP))
                .kb("Troubleshooting Windows Update error 0x80070422");
    }

    private HintBody complianceHints(String deviceId, HintBody.Affected who) {
        Device d = require(Device.class, deviceId);
        String h = d.getHostname();
        var failing = devices.evaluateDeviceCompliance(deviceId).checks().stream().filter(c -> !c.compliant()).toList();
        var defender = service(deviceId, "WinDefend");
        var firewall = service(deviceId, "MpsSvc");
        List<String> fix = new ArrayList<>();
        List<String> powershell = new ArrayList<>(List.of("Connect-Computer " + h));
        if (!d.isEncryptionEnabled()) {
            fix.add("In " + INTUNE.name() + " > Devices, open " + h + " and click \"Enable BitLocker\" (only shown while encryption is off).");
            powershell.addAll(List.of("Get-BitLockerVolume", "Enable-BitLocker"));
        }
        if (defender != null && !"Running".equals(defender.getStatus())) {
            fix.add("In " + RDP.name() + " connected to " + h + ", open Services and Start \"" + defender.getDisplayName() + "\" (WinDefend).");
            powershell.add("Start-Service -Name WinDefend");
        }
        if (firewall != null && !"Running".equals(firewall.getStatus())) {
            fix.add("In " + RDP.name() + " connected to " + h + ", open Services and Start \"" + firewall.getDisplayName() + "\" (MpsSvc).");
            powershell.add("Start-Service -Name MpsSvc");
        }
        if (fix.isEmpty()) {
            fix.add(!failing.isEmpty() ? "Remediate each failing policy listed under the device's compliance details."
                    : "The underlying settings already look healthy — the device just needs to check in again.");
        }
        fix.add("Back in Intune, open " + h + " and click \"Sync\" — compliance is only re-evaluated on sync.");
        powershell.add("Get-MgDevice " + h);
        return HintBody.of("Intune compliance failure",
                "Intune is reporting the device as Noncompliant. Find out which assigned policy it's failing — Intune's device page tells you — then fix that setting on the device itself.",
                !failing.isEmpty() ? h + " fails: " + failing.stream().map(f -> f.policyName() + " — " + f.reason()).collect(Collectors.joining("; "))
                        : h + " currently passes every policy check but its stored status is " + d.getComplianceStatus() + "; it needs a fresh sync.",
                plus(deviceAffected(d, who), a("Compliance", d.getComplianceStatus().replace("_", " "))), INTUNE,
                List.of("Open " + INTUNE.name() + ", stay on the \"Devices\" tab, and search for \"" + h + "\".",
                        "Open the device and click \"Sync\" to see the per-policy compliance breakdown; note which checks fail.",
                        "Check the \"Encryption\" field and, via " + RDP.name() + " > Services, the Windows Defender (WinDefend) and Windows Firewall (MpsSvc) services."),
                fix, powershell,
                List.of("After Sync, the device shows COMPLIANT and every policy check passes (Get-MgDevice " + h + " shows IsCompliant : true).", RESOLVE_STEP))
                .kb("Investigating and remediating a noncompliant Intune device");
    }

    private HintBody assetHints(String employeeId, Asset affectedAsset) {
        Employee e = require(Employee.class, employeeId);
        Asset broken = affectedAsset != null ? affectedAsset
                : db.first("from Asset a where a.environmentId = :env and a.assignedEmployeeId = :e and a.status = 'IN_REPAIR' and a.category in ('LAPTOP', 'DESKTOP')"
                        + " order by a.createdAt, a.id", Asset.class, "e", employeeId).orElse(null);
        long spares = db.count("select count(a) from Asset a where a.environmentId = :env and a.status = 'IN_STORAGE' and a.category in ('LAPTOP', 'DESKTOP')"
                + " and a.assignedEmployeeId is null");
        List<HintBody.Affected> affected = new ArrayList<>(List.of(a("User", userLabel(e))));
        if (broken != null) affected.add(a("Failed asset", broken.getAssetTag() + " (" + broken.getStatus().replace("_", " ") + ")"));
        affected.add(a("Spare laptops/desktops in storage", String.valueOf(spares)));
        return HintBody.of("Failed hardware — replacement needed",
                "The user's computer is physically broken and already pulled for repair. This isn't a troubleshooting job — it's an inventory job: get them a working machine.",
                e.getDisplayName() + "'s " + (broken != null ? "asset " + broken.getAssetTag() : "computer") + " is In Repair, so they have no in-use laptop or desktop assigned.",
                affected, ASSETS,
                List.of("Open " + ASSETS.name() + " and search for " + (broken != null ? broken.getAssetTag() : e.getDisplayName()) + " to confirm the failed device's status is In Repair.",
                        "Filter the list by status In Storage and category Laptop (or Desktop) to find an unassigned spare."),
                List.of("Open the spare asset and click \"Check Out\".", "Pick " + e.getDisplayName() + " in the employee picker and confirm. The asset moves to In Use, assigned to them.",
                        "Leave the failed asset In Repair until the vendor returns it (\"Repair Complete\" later puts it back into storage)."),
                List.of(), List.of(e.getDisplayName() + "'s Employee Directory \"Hardware\" tab lists the new asset as In Use.", RESOLVE_STEP))
                .note("Hardware assignment is done in Asset Management; there's no PowerShell equivalent in this simulator.")
                .kb("Replacing a failed laptop and transferring the employee's assignment");
    }

    private HintBody printerHints(String printerId, HintBody.Affected who) {
        Printer p = require(Printer.class, printerId);
        boolean spooler = !p.isSpoolerRunning() || "Error".equals(p.getStatus());
        return HintBody.of("Network printer offline",
                "Several people near the same printer are affected, so it's not one user's PC. Look at the printer and its queue on the print server.",
                spooler ? p.getName() + " is in status " + p.getStatus() + " with its print-server spooler " + (p.isSpoolerRunning() ? "running" : "stopped") + " (" + p.getQueuedJobs()
                        + " job(s) queued)." : p.getName() + " is marked " + p.getStatus() + " on the print server.",
                List.of(a("Printer", p.getName() + " — " + p.getLocation()), a("Shared as", p.getSharedAs() != null ? p.getSharedAs() : "—"), who), PRINTERS,
                List.of("Open " + PRINTERS.name() + " and find " + p.getName() + ".", "Check its Status (" + p.getStatus() + "), spooler state, and queued job count."),
                spooler ? List.of("Click \"Restart spooler\" on " + p.getName() + " — this restarts the spooler, clears the stuck queue, and brings it Online.")
                        : List.of("Click \"Bring online\" on " + p.getName() + ".",
                                "If it still reports an error afterwards, use \"Restart spooler\" (or \"Reinstall driver\" for a corrupted driver)."),
                List.of("Get-Printer", "Get-PrintJob -PrinterName " + p.getName()),
                List.of(p.getName() + " shows Online with the spooler running (Get-Printer lists it as Online).", RESOLVE_STEP))
                .note("Printer state is changed from Printer Management; the PowerShell cmdlets here are read-only.")
                .kb(spooler ? "Restarting the Print Spooler service to clear a stuck print queue" : "Bringing an offline network printer back online");
    }

    private HintBody domainHints(String deviceId, HintBody.Affected who) {
        Device d = require(Device.class, deviceId);
        String h = d.getHostname();
        return HintBody.of("Broken domain trust relationship",
                "Domain sign-ins fail on one specific workstation with a trust-relationship error, while the same user can sign in elsewhere. Look at that computer's membership in the domain.",
                h + " is no longer joined to " + organizations.load().adDomain() + ", so it can't authenticate domain accounts.", deviceAffected(d, who), INTUNE,
                List.of("Open " + INTUNE.name() + " > Devices and search for \"" + h + "\".", "Open the device — \"Domain joined\" shows No."),
                List.of("Click \"Join Domain\" on " + h + "'s device page.", "Then click \"Restart\" so the user signs in against the restored trust."),
                List.of("Get-MgDevice " + h, "Restart-Computer -ComputerName " + h), List.of("\"Domain joined\" shows Yes on the device page.", RESOLVE_STEP))
                .note("Joining the domain is an Intune device action here; there's no Add-Computer cmdlet.").kb("Fixing a broken domain trust relationship on a workstation");
    }

    private HintBody localUserHints(String deviceId, String username, HintBody.Affected who) {
        Device d = require(Device.class, deviceId);
        String h = d.getHostname();
        return HintBody.of("Disabled local account",
                "This is about an account that lives on the device itself, not in Active Directory — ADUC won't show it. Inspect the computer's local accounts from a remote shell.",
                "The local account \"" + username + "\" on " + h + " is disabled.", plus(deviceAffected(d, who), a("Local account", username)), POWERSHELL,
                List.of("Open " + POWERSHELL.name() + ".", "Run Connect-Computer " + h + " to target the device.", "Run Get-LocalUser — \"" + username + "\" shows Enabled False."),
                List.of("Run Enable-LocalUser -Name " + username + "."),
                List.of("Connect-Computer " + h, "Get-LocalUser", "Enable-LocalUser -Name " + username, "net localgroup administrators"),
                List.of("Get-LocalUser -Name " + username + " shows Enabled : true.", RESOLVE_STEP))
                .kb("Checking and resetting a local user account with net user / Get-LocalUser");
    }

    private HintBody firewallHints(String deviceId, String ruleName, HintBody.Affected who) {
        Device d = require(Device.class, deviceId);
        String h = d.getHostname();
        FirewallRule rule = db.first("from FirewallRule r where r.environmentId = :env and r.deviceId = :d and r.name = :n", FirewallRule.class, "d", deviceId, "n", ruleName)
                .orElse(null);
        return HintBody.of("Overly broad firewall block rule",
                "One application on one device can't reach its service port, but the network and the firewall service are fine. Something in the device's firewall *rules* is blocking it.",
                "The inbound rule \"" + ruleName + "\"" + (rule != null ? " (" + rule.getAction() + " " + rule.getProtocol() + " " + Objects.requireNonNullElse(rule.getLocalPort(), "any") + ")" : "")
                        + " on " + h + " blocks the application's port.",
                plus(deviceAffected(d, who), a("Firewall rule", ruleName)), RDP,
                cat(connectSteps(h), "Open Windows Defender Firewall and find \"" + ruleName + "\" — it's enabled."),
                List.of("Click \"Disable\" next to that one rule in Windows Defender Firewall. Don't stop the firewall service itself — that would break compliance."),
                List.of("Connect-Computer " + h, "Get-NetFirewallRule", "Disable-NetFirewallRule -DisplayName \"" + ruleName + "\""),
                List.of("Get-NetFirewallRule \"" + ruleName + "\" shows Enabled : false.", "Test-NetConnection " + h + " -Port 8080 succeeds.", RESOLVE_STEP))
                .kb("Configuring Windows Firewall rules for a line-of-business app");
    }

    /** Tickets with no machine-checkable resolution: guidance that says plainly what the simulator doesn't model. */
    static HintBody judgmentCallHints(String category, String subcategory, Employee e, String hostname) {
        HintBody.Affected user = a("User", userLabel(e));
        List<HintBody.Affected> device = hostname != null ? List.of(a("Device", hostname)) : List.of();
        List<HintBody.Affected> userAndDevice = new ArrayList<>(List.of(user));
        userAndDevice.addAll(device);
        String close = "Document what you checked and did as a work note, then set the ticket to Resolved — it has no automated resolution check.";
        String key = category + "/" + (subcategory != null ? subcategory : "");
        String u = e.getUsername();
        String n = e.getDisplayName();
        if (key.startsWith("Identity/MFA")) {
            return HintBody.of("MFA registration problem",
                    "This is a cloud-identity issue. Look at the user in Entra ID — their MFA registration state and recent sign-in attempts.",
                    n + " has no completed MFA registration, and a recent sign-in from an unrecognized location failed with \"MFA required but not registered\".", List.of(user), ENTRA,
                    List.of("Open " + ENTRA.name() + " > \"Sign-in Logs\" and search for " + n + " — note any failures and their location.",
                            "On the \"Users\" tab, open " + n + " and check \"MFA registered\" on the Entra ID tab."),
                    List.of("If the unfamiliar sign-in looks malicious, click \"Block Sign-in (Conditional Access)\" first and reset the password in ADUC.",
                            "Click \"Require MFA Re-registration\" so the user is prompted to register again, walk them through it, then \"Mark MFA Registered\" once done."),
                    List.of("Get-MgUser " + u), List.of("\"MFA registered\" shows Yes and sign-in is not blocked.", close)).kb("Guiding a user through MFA registration");
        }
        if (key.startsWith("File Services/Permissions")) {
            return HintBody.of("Shared drive access denied",
                    "Access to a share is granted through security-group membership. Compare the groups the user is in with the group that grants the share.",
                    n + " isn't a member of the security group that grants access to the share (for the Finance share, \"Finance-ReadOnly\").", List.of(user), ADUC,
                    List.of("In " + ADUC.name() + ", search for \"" + u + "\" and check the \"Security group memberships\" list on the Active Directory tab.",
                            "Switch to the \"Security Groups\" tab and open the group that grants the share."),
                    List.of("On the group's page click \"Add Member\", search for " + n + ", and select them.", "Have the user sign out and back in (group membership applies at logon)."),
                    List.of("Get-ADGroupMember -Identity Finance-ReadOnly", "Add-ADGroupMember -Identity Finance-ReadOnly -Members " + u),
                    List.of("Get-ADGroupMember -Identity Finance-ReadOnly lists " + u + ".", close)).kb("Restoring access to a shared network drive");
        }
        if (key.startsWith("Security/BitLocker")) {
            return HintBody.of("BitLocker recovery prompt",
                    "The drive is fine — the device wants its BitLocker recovery key after a firmware change. That key is escrowed in Intune.",
                    (hostname != null ? hostname : "The device") + " entered BitLocker recovery after a firmware update and needs its 48-digit recovery key.", userAndDevice, INTUNE,
                    List.of("Open " + INTUNE.name() + " > Devices, search for " + (hostname != null ? hostname : "the user's device") + ", and open it.",
                            "Verify the caller's identity before disclosing anything."),
                    List.of("Reveal the \"BitLocker recovery key\" with the eye icon and read it to the verified user.",
                            "Once they're back in, click \"Rotate BitLocker Key\" — a disclosed key must not stay valid."),
                    hostname != null ? List.of("Connect-Computer " + hostname, "Get-BitLockerVolume") : List.of(),
                    List.of("The device boots normally and the recovery key shown in Intune has changed.", close)).kb("Handling a BitLocker recovery key prompt at startup");
        }
        if (key.startsWith("Intune/Enrollment")) {
            return HintBody.of("Device missing from Intune", "The computer exists in Active Directory but isn't managed by Intune. Compare what ADUC and Intune each know about it.",
                    (hostname != null ? hostname : "The device") + " is domain-joined but not enrolled in Intune, so no compliance policies apply.", userAndDevice, INTUNE,
                    List.of("In " + ADUC.name() + ", confirm the computer object exists in the user's OU.",
                            "In " + INTUNE.name() + " > Devices, search for " + (hostname != null ? hostname : "it") + " and check its enrollment/compliance state (NOT EVALUATED means unenrolled)."),
                    List.of("Follow the linked KB article's enrollment procedure with the user."), hostname != null ? List.of("Get-MgDevice " + hostname) : List.of(), List.of(close))
                    .note("Re-enrolling an existing device isn't modeled as a button in this simulator — this ticket is about diagnosis and documentation.")
                    .kb("Enrolling a domain-joined computer that is missing from Intune");
        }
        if (key.startsWith("Windows/User Profile")) {
            return HintBody.of("Corrupted user profile", "Windows logged the user in with a temporary profile. The device's event log will say why.",
                    "The User Profile Service on " + (hostname != null ? hostname : "the device") + " couldn't load " + n + "'s profile (Event ID 1511).", userAndDevice, RDP,
                    hostname != null ? cat(connectSteps(hostname), "Open Event Viewer and find the \"User Profile Service\" error, Event ID 1511.")
                            : List.of("Connect to the device in " + RDP.name() + " and check Event Viewer."),
                    List.of("Follow the linked KB article: back up the user's data, rename the corrupted profile, and let Windows rebuild it at next logon."),
                    hostname != null ? List.of("Connect-Computer " + hostname, "Get-WinEvent") : List.of(), List.of(close))
                    .note("Profile repair itself isn't modeled in this simulator; finding the 1511 event is the diagnostic goal.")
                    .kb("Repairing a corrupted Windows user profile (temporary profile)");
        }
        if (key.startsWith("Microsoft 365/Outlook")) {
            return HintBody.of("Outlook credential prompt loop",
                    "Repeated prompts despite a correct password usually mean authentication is failing somewhere other than the password itself. Check the user's sign-in history and account state.",
                    "Outlook on " + (hostname != null ? hostname : "the user's PC") + " keeps failing modern authentication for " + n + ".", userAndDevice, ENTRA,
                    List.of("In " + ENTRA.name() + " > \"Sign-in Logs\", search for " + n + " and look for failures against Exchange Online.",
                            "In ADUC, confirm the account isn't locked or expired."),
                    List.of("Follow the linked KB article (clear cached credentials, recreate the Outlook profile if needed)."),
                    List.of("Get-ADUser -Identity " + u + " -Properties LockedOut", "Get-MgUser " + u), List.of(close)).kb("Resolving repeated Outlook credential prompts");
        }
        if (key.startsWith("Onboarding")) {
            return HintBody.of("New-hire onboarding", "Onboarding touches several consoles in order: identity first, then hardware, then device management.",
                    "A new employee needs an AD account (which syncs to Entra), a laptop assigned, and that laptop enrolled.", List.of(a("Requested by", n)), DIRECTORY,
                    List.of("Read the request details and confirm the start date and job title with HR."),
                    List.of(DIRECTORY.name() + ": click \"New Employee\" and fill in the details — the AD account syncs to Entra ID immediately.",
                            ASSETS.name() + ": open an In Storage laptop and \"Check Out\" to the new employee.",
                            "Administrator Control Panel > Enroll Device: enroll the laptop for the new employee (admin only)."),
                    List.of("Get-ADUser -Identity <new username>"), List.of("The employee appears in ADUC and Entra, with an In Use laptop.", close))
                    .kb("Provisioning accounts and hardware for a new employee (onboarding)");
        }
        if (key.startsWith("Software/Installation")) {
            return HintBody.of("Software installation request", "Software goes onto managed devices through Intune, not by hand.",
                    n + " needs an application deployed to their workstation.", userAndDevice, INTUNE,
                    List.of("Confirm which app and that the request is approved.", "In " + INTUNE.name() + " > Devices, find " + n + "'s device."),
                    List.of("On the device page, click \"Deploy app\", enter the app name/version, and click \"Deploy\"."), List.of(),
                    List.of("The app shows as installed (Succeeded) on the device page. If the deployment failed, retry it.", close));
        }
        if (key.startsWith("Microsoft 365/Distribution List")) {
            return HintBody.of("Distribution list membership", "Distribution lists are groups in Active Directory.", n + " was left off a department list after a transfer.",
                    List.of(user), ADUC, List.of("In " + ADUC.name() + " > \"Security Groups\", find the department's list (type DISTRIBUTION) or department group."),
                    List.of("Open the group, click \"Add Member\", and select " + n + "."), List.of("Add-ADGroupMember -Identity <group> -Members " + u),
                    List.of("Get-ADGroupMember -Identity <group> lists " + u + ".", close)).kb("Adding and removing members from a security group");
        }
        return HintBody.of(category + (truthy(subcategory) ? " / " + subcategory : "") + " request",
                "This ticket is a judgment call with no single broken setting behind it. Start by confirming exactly what the requester needs.",
                "No automated fault is attached to this ticket.", userAndDevice, KB,
                List.of("Search the " + KB.name() + " for \"" + (subcategory != null ? subcategory : category) + "\" to find the relevant procedure.",
                        "Review " + n + "'s record in the " + DIRECTORY.name() + " for context."),
                List.of("Fulfil the request following the KB procedure."), List.of(), List.of(close));
    }

    // ── reveal tracking ──

    public int getRevealedLevels(String ticketId) {
        return db.list("select r.level from HintReveal r where r.environmentId = :env and r.ticketId = :t", Integer.class, "t", ticketId).stream().mapToInt(Integer::intValue).max()
                .orElse(0);
    }

    /** Only the levels already revealed go to the browser. */
    public ObjectNode redactHints(ObjectNode hints, int revealed) {
        ObjectNode out = mapper.createObjectNode();
        for (String k : List.of("ticketNumber", "scenario", "automatedCheck", "checkSatisfied")) out.set(k, hints.get(k));
        for (int level = 1; level <= 3; level++) {
            if (revealed < level) continue;
            for (String field : HINT_LEVEL_FIELDS.get(level)) if (hints.has(field)) out.set(field, hints.get(field));
        }
        return out;
    }

    /** The GET/POST response: revealed levels and the redacted hints. */
    @Transactional(readOnly = true)
    public ObjectNode respond(String ticketId) {
        int revealed = getRevealedLevels(ticketId);
        ObjectNode out = mapper.createObjectNode();
        out.put("revealed", revealed);
        out.set("hints", redactHints(getTicketHints(ticketId), revealed));
        return out;
    }

    @Transactional(readOnly = true)
    public boolean ticketExists(String ticketId) {
        return ticketId != null && db.find(Ticket.class, ticketId) != null;
    }

    /** Records that a level was revealed (in order, once per ticket). Throws IllegalArgumentException with the user-facing message. */
    @Transactional
    public int revealHint(String ticketId, double level, SimActor actor) {
        if (!(level == 1 || level == 2 || level == 3)) throw new IllegalArgumentException("Hint level must be 1, 2, or 3.");
        int lvl = (int) level;
        Ticket ticket = require(Ticket.class, ticketId);
        int current = getRevealedLevels(ticketId);
        if (lvl > current + 1) throw new IllegalArgumentException("Reveal hint " + (current + 1) + " first.");
        if (lvl <= current) return current;
        if (db.count("select count(r) from HintReveal r where r.environmentId = :env and r.ticketId = :t and r.level = :l", "t", ticketId, "l", lvl) > 0) return lvl;
        db.persist(new HintReveal(Db.env(), Ids.newId()).setTicketId(ticketId).setLevel(lvl).setSessionId(ticket.getSessionId()).setOperatorName(actor.displayName()));
        db.persist(new TicketActivity(Db.env(), Ids.newId()).setTicketId(ticketId).setActor(actor.displayName()).setAction("HINT_REVEALED")
                .setDetails("Hint level " + lvl + " revealed"));
        audit.log(actor, "HINT_REVEALED", "Ticket", ticketId, ticket.getNumber() + ": hint level " + lvl);
        return lvl;
    }
}
