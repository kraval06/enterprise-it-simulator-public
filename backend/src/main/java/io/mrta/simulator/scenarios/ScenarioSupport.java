package io.mrta.simulator.scenarios;

import io.mrta.simulator.common.ids.Ids;
import io.mrta.simulator.common.org.Org;
import io.mrta.simulator.common.tenancy.Db;
import io.mrta.simulator.domain.model.Device;
import io.mrta.simulator.domain.model.DeviceService;
import io.mrta.simulator.domain.model.Employee;
import io.mrta.simulator.organization.OrganizationService;
import io.mrta.simulator.organization.OrganizationService.OrgConfig;
import io.mrta.simulator.simaudit.AuditEvent;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.springframework.stereotype.Component;

/** Port of scenarios/helpers.ts plus factory.ts fill(): resource pickers and small fault helpers shared by every scenario. */
@Component
public class ScenarioSupport {

    private static final Pattern VIP_TITLE = Pattern.compile("\\b(Chief|President|Officer|VP|Vice President|Director|Head of)\\b", Pattern.CASE_INSENSITIVE);
    public static final List<String> SOURCES = List.of("PHONE", "SELF_SERVICE_PORTAL", "EMAIL", "WALK_IN");
    public static final Map<String, Integer> SLA_HOURS = Map.of("P1", 4, "P2", 8, "P3", 24, "P4", 72);
    public static final String FIREWALL_BLOCK_RULE = "Block - Legacy Billing Port 8080";

    /** referenceData.ts DISPATCH_APP / REVENUE_PORTAL and their names before the rebrand (FORMER_APP_NAMES). */
    public static final String DISPATCH_APP = "FieldOps Dispatch";
    public static final Map<String, List<String>> FORMER_APP_NAMES = Map.of(DISPATCH_APP, List.of("TransitOps Dispatch"),
            "Revenue Reporting Portal", List.of("Fare Revenue Portal"));

    /**
     * referenceData.ts lobAppName: the name a line-of-business enterprise app has in this environment, the current one or
     * a former one still in use (environments created before the rebrand keep the old names; nothing renames them).
     */
    public static String lobAppName(Db db, String current) {
        List<String> names = new ArrayList<>(List.of(current));
        names.addAll(FORMER_APP_NAMES.getOrDefault(current, List.of()));
        List<String> found = db.list("select a.name from EnterpriseApp a where a.environmentId = :env and a.name in :n", String.class, "n", names);
        return names.stream().filter(found::contains).findFirst().orElse(current);
    }
    public static final String BAD_DNS = "8.8.8.8,1.1.1.1";
    public static final long DAY = 86_400_000L;

    public record Target(Device device, Employee employee) {
    }

    private final Db db;
    private final OrganizationService organizations;
    private final io.mrta.simulator.common.org.Catalogs catalogs;

    public ScenarioSupport(Db db, OrganizationService organizations, io.mrta.simulator.common.org.Catalogs catalogs) {
        this.db = db;
        this.organizations = organizations;
        this.catalogs = catalogs;
    }

    public tools.jackson.databind.JsonNode cat() {
        return catalogs.current();
    }

    public tools.jackson.databind.JsonNode rawCat() {
        return catalogs.raw();
    }

    /** referenceData DENY_GROUP. */
    public String denyGroupName() {
        return cat().path("reference").path("denyGroup").asString();
    }

    public Db db() {
        return db;
    }

    public Org org() {
        return new Org(organizations.load());
    }

    /** VIP requesters (by job title) get one priority step up and High impact/urgency. */
    public static ScenarioTicket.Level escalate(Employee e, String priority, String impact, String urgency) {
        if (!VIP_TITLE.matcher(e.getJobTitle() == null ? "" : e.getJobTitle()).find()) return new ScenarioTicket.Level(priority, impact, urgency);
        String bumped = switch (priority) {
            case "P4" -> "P3";
            case "P3" -> "P2";
            default -> "P1";
        };
        return new ScenarioTicket.Level(bumped, "High", "High");
    }

    public static String kind(Device d) {
        return "WINDOWS_DESKTOP".equals(d.getDeviceType()) ? "desktop" : "laptop";
    }

    public static String source(ScenarioContext ctx) {
        return ctx.rng().pick(SOURCES);
    }

    public void audit(ScenarioContext ctx, String action, String targetType, String targetId, String details) {
        db.persist(new AuditEvent(Db.env(), Ids.newId(), ctx.actor().id(), ctx.actor().displayName(), action, targetType, targetId, details, true, null));
    }

    private static Object[] concat(Object[] a, Object... b) {
        Object[] out = new Object[a.length + b.length];
        System.arraycopy(a, 0, out, 0, a.length);
        System.arraycopy(b, 0, out, a.length, b.length);
        return out;
    }

    /** An active, non-busy employee matching {@code where} (JPQL on alias {@code e}), ordered by id. */
    public Employee pickEmployee(ScenarioContext ctx, String where, Object... params) {
        List<Employee> all = db.list("select e from Employee e where e.environmentId = :env and e.employmentStatus = 'ACTIVE'" + (where == null || where.isEmpty() ? "" : " and " + where)
                + " order by e.id", Employee.class, params);
        List<Employee> free = all.stream().filter(e -> !ctx.busy().contains(e.getId())).toList();
        return free.isEmpty() ? null : ctx.rng().pick(free);
    }

    public Employee pickEmployee(ScenarioContext ctx) {
        return pickEmployee(ctx, null);
    }

    /**
     * A healthy, assigned, non-busy Windows device and its primary user. {@code where} is JPQL on aliases {@code d} (device)
     * and {@code e} (its assigned employee).
     */
    public Target pickDevice(ScenarioContext ctx, String where, Object... params) {
        List<Object[]> rows = db.list("select d, e from Device d join Employee e on e.environmentId = d.environmentId and e.id = d.assignedEmployeeId"
                + " where d.environmentId = :env and d.retired = false and d.deviceType in ('WINDOWS_LAPTOP', 'WINDOWS_DESKTOP') and d.onlineStatus = 'ONLINE'"
                + " and e.employmentStatus = 'ACTIVE'" + (where == null || where.isEmpty() ? "" : " and " + where) + " order by d.hostname, d.id", Object[].class, params);
        List<Target> free = new ArrayList<>();
        for (Object[] r : rows) {
            Device d = (Device) r[0];
            Employee e = (Employee) r[1];
            if (!ctx.busy().contains(d.getId()) && !ctx.busy().contains(e.getId())) free.add(new Target(d, e));
        }
        return free.isEmpty() ? null : ctx.rng().pick(free);
    }

    public Target pickDevice(ScenarioContext ctx) {
        return pickDevice(ctx, null);
    }

    public void setCompliance(String deviceId) {
        Device d = db.find(Device.class, deviceId);
        d.setComplianceStatus("NONCOMPLIANT").setLastCheckIn(Instant.now());
    }

    public boolean stopService(String deviceId, String serviceName) {
        DeviceService svc = service(deviceId, serviceName);
        if (svc == null || !"Running".equals(svc.getStatus())) return false;
        svc.setStatus("Stopped");
        return true;
    }

    public DeviceService service(String deviceId, String serviceName) {
        return db.first("from DeviceService s where s.environmentId = :env and s.deviceId = :d and s.serviceName = :n", DeviceService.class, "d", deviceId, "n", serviceName)
                .orElse(null);
    }

    private static final Pattern PLACEHOLDER = Pattern.compile("\\{(\\w+)(?::([\\w-]+))?\\}");

    /**
     * factory.ts fill(): {key} from the ticket's data, plus organization tokens {org:shortName|name|adDomain|emailDomain|prefix}
     * and {srv:FS01}. Unknown placeholders stay as written.
     */
    public String fill(String text, Map<String, String> data) {
        if (text == null) return null;
        OrgConfig o = organizations.load();
        Matcher m = PLACEHOLDER.matcher(text);
        StringBuilder out = new StringBuilder();
        while (m.find()) {
            String k = m.group(1);
            String arg = m.group(2);
            String rep;
            if (arg == null) rep = data.getOrDefault(k, m.group());
            else if ("srv".equals(k)) rep = new Org(o).srv(arg);
            else if ("org".equals(k)) rep = switch (arg) {
                case "prefix", "hostnamePrefix" -> o.hostnamePrefix();
                case "name" -> o.name();
                case "shortName" -> o.shortName();
                case "emailDomain" -> o.emailDomain();
                case "adDomain" -> o.adDomain();
                case "serviceDeskName" -> o.serviceDeskName();
                case "portalName" -> o.portalName();
                default -> m.group();
            };
            else rep = m.group();
            m.appendReplacement(out, Matcher.quoteReplacement(rep));
        }
        m.appendTail(out);
        return out.toString();
    }
}
