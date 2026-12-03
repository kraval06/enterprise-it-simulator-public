package io.mrta.simulator.organization;

import io.mrta.simulator.common.ids.Ids;
import io.mrta.simulator.common.tenancy.EnvironmentContext;
import io.mrta.simulator.organization.OrganizationService.OrgConfig;
import io.mrta.simulator.organization.OrganizationService.OrgIdentity;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.sql.Timestamp;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.function.UnaryOperator;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Service;
import tools.jackson.databind.json.JsonMapper;

/**
 * Port of src/server/services/organizationMigrationService.ts, for one training environment (the current
 * {@link EnvironmentContext}): rename the simulated organization (name, short name, mail and AD domains, computer-name
 * prefix, Service Desk and portal names) in place.
 *
 * <p>Nothing is recreated: rows keep their ids, so every relationship still holds; only identifiers change. Structured
 * identifiers (mail addresses, distinguished names, OU paths, computer and server names, reservations) are rewritten by
 * rule; current-state descriptions only where an exact old identifier appears; history (audit, event logs, ticket text
 * and comments, sign-in logs, summaries) is never rewritten. Open tickets whose text names an old identifier get an
 * internal note mapping old → new.
 *
 * <p>{@link #plan} is read-only (the preview). {@link #apply} re-plans inside the caller's transaction, applies,
 * verifies (counts, ids, password hashes, relationships, history untouched, no structured identifier left behind) and
 * throws {@link MigrationException} on any failure, so the caller's transaction rolls everything back.
 */
@Service
public class OrganizationMigrationService {

    public static class MigrationException extends RuntimeException {
        public MigrationException(String message) {
            super(message);
        }
    }

    public record FieldChange(String model, String id, String field, String from, String to) {
    }

    public record TicketNote(String ticketId, String number, List<List<String>> mappings) {
    }

    public record Plan(OrgConfig from, OrgIdentity to, boolean noop, List<String> conflicts, List<String> notMigrated,
            Map<String, Integer> counts, Map<String, String> hostRenames, List<FieldChange> changes, List<TicketNote> ticketNotes,
            Map<String, Long> historyKept) {
    }

    public record ApplyResult(Plan plan, String migrationId, List<String> verification) {
    }

    /** src/lib/org.ts IDENTITY_FIELDS. */
    static final List<String> IDENTITY_FIELDS = List.of("name", "shortName", "emailDomain", "adDomain", "hostnamePrefix", "serviceDeskName", "portalName");
    static final int MAX_HOSTNAME_LENGTH = 15;
    /** src/lib/org.ts SERVER_ROLES. */
    static final List<String> SERVER_ROLES = List.of("DC01", "DC02", "DNS01", "DNS02", "DHCP01", "FS01", "FS02", "APP01", "APP02", "VPN-GW01");
    private static final List<String> UPDATE_ORDER = List.of("Device", "NetworkResource", "Asset", "Employee", "OrganizationalUnit", "FileShare",
            "SecurityGroup", "GroupPolicyObject", "InfraCertificate", "Printer", "LocalUser", "SoftwareCatalogApp", "SoftwareInstallation",
            "EnterpriseApp", "RegistryValue", "KnowledgeArticle", "Ticket");
    private static final Set<String> UNIQUE = Set.of("Device.hostname", "NetworkResource.name", "Employee.email", "OrganizationalUnit.path",
            "FileShare.uncPath", "SoftwareCatalogApp.name");
    private static final Map<String, String> TABLES = Map.ofEntries(Map.entry("Device", "device"), Map.entry("NetworkResource", "network_resource"),
            Map.entry("Asset", "asset"), Map.entry("Employee", "employee"), Map.entry("OrganizationalUnit", "organizational_unit"),
            Map.entry("FileShare", "file_share"), Map.entry("DriveMapping", "drive_mapping"), Map.entry("MonitorDevice", "monitor_device"),
            Map.entry("SecurityGroup", "security_group"), Map.entry("GroupPolicyObject", "group_policy_object"),
            Map.entry("InfraCertificate", "infra_certificate"), Map.entry("Printer", "printer"), Map.entry("LocalUser", "local_user"),
            Map.entry("SoftwareCatalogApp", "software_catalog_app"), Map.entry("SoftwareInstallation", "software_installation"),
            Map.entry("EnterpriseApp", "enterprise_app"), Map.entry("RegistryValue", "registry_value"), Map.entry("KnowledgeArticle", "knowledge_article"),
            Map.entry("Ticket", "ticket"));
    /** Models whose updatedAt is Prisma @updatedAt: the legacy update stamps it. */
    private static final Set<String> STAMPED = Set.of("Device", "Asset", "Employee", "DriveMapping", "GroupPolicyObject", "LocalUser", "RegistryValue", "Ticket");
    private static final String OPEN_TICKET = "archived = false AND status <> 'CLOSED'";
    private static final JsonMapper JSON = JsonMapper.builder().build();

    private final JdbcClient jdbc;
    private final OrganizationService organization;

    public OrganizationMigrationService(JdbcClient jdbc, OrganizationService organization) {
        this.jdbc = jdbc;
        this.organization = organization;
    }

    // ── identity helpers (src/lib/org.ts) ───────────────────────────────────────────────────

    static String get(OrgIdentity o, String field) {
        return switch (field) {
            case "name" -> o.name();
            case "shortName" -> o.shortName();
            case "emailDomain" -> o.emailDomain();
            case "adDomain" -> o.adDomain();
            case "hostnamePrefix" -> o.hostnamePrefix();
            case "serviceDeskName" -> o.serviceDeskName();
            case "portalName" -> o.portalName();
            default -> throw new IllegalArgumentException(field);
        };
    }

    static OrgIdentity identityOf(OrgConfig c) {
        return new OrgIdentity(c.name(), c.shortName(), c.emailDomain(), c.adDomain(), c.hostnamePrefix(), c.serviceDeskName(), c.portalName());
    }

    static String dcComponents(String adDomain) {
        StringBuilder sb = new StringBuilder();
        for (String p : adDomain.split("\\.", -1)) {
            if (!sb.isEmpty()) sb.append(',');
            sb.append("DC=").append(p);
        }
        return sb.toString();
    }

    static String textProblem(String label, String value, int max) {
        String v = value == null ? "" : value.trim();
        if (v.isEmpty()) return label + " is required.";
        if (v.length() > max) return label + " can't be longer than " + max + " characters.";
        if (Pattern.compile("[\\x00-\\x1f<>]").matcher(v).find()) return label + " can't contain control characters or < >.";
        return null;
    }

    static String shortNameProblem(String value) {
        String t = textProblem("Short name", value, 16);
        if (t != null) return t;
        if (!value.trim().matches("[A-Za-z][A-Za-z0-9&]*")) return "Short name: letters and digits only, starting with a letter, no spaces.";
        return null;
    }

    static String domainProblem(String domain) {
        String d = domain == null ? "" : domain.trim();
        if (d.isEmpty()) return "A domain is required.";
        if (!d.equals(d.toLowerCase(Locale.ROOT))) return "Use lower case.";
        if (d.length() > 253) return "A domain name can't be longer than 253 characters.";
        String[] labels = d.split("\\.", -1);
        if (labels.length < 2) return "Use at least two labels, e.g. northstar.example.";
        for (String l : labels) {
            if (l.isEmpty()) return "Empty label (two dots in a row, or a leading/trailing dot).";
            if (l.length() > 63) return "\"" + l + "\" is longer than 63 characters.";
            if (!l.matches("[a-z0-9-]+")) return "\"" + l + "\" may only contain letters, digits and hyphens.";
            if (l.startsWith("-") || l.endsWith("-")) return "\"" + l + "\" can't start or end with a hyphen.";
        }
        if (!labels[labels.length - 1].matches("[a-z]{2,63}")) return "The last label must be letters only (e.g. .example, .test, .com).";
        return null;
    }

    static String hostnamePrefixProblem(String prefix) {
        String p = prefix == null ? "" : prefix.trim();
        if (p.isEmpty()) return "A prefix is required.";
        if (!p.matches("[A-Z][A-Z0-9]*")) return "Use upper-case letters and digits only, starting with a letter (no hyphen: it's added for you).";
        int longest = Math.max(SERVER_ROLES.stream().mapToInt(String::length).max().orElse(0), "LT0000".length());
        if (p.length() + 1 + longest > MAX_HOSTNAME_LENGTH) {
            return "Too long: " + p + "-VPN-GW01 would exceed the " + MAX_HOSTNAME_LENGTH + "-character computer-name limit (max "
                    + (MAX_HOSTNAME_LENGTH - 1 - longest) + " characters).";
        }
        return null;
    }

    /** Every problem with a proposed identity, by field (identityProblems). */
    public static Map<String, String> identityProblems(OrgIdentity o) {
        Map<String, String> out = new LinkedHashMap<>();
        put(out, "name", textProblem("Organization name", o.name(), 80));
        put(out, "shortName", shortNameProblem(o.shortName()));
        put(out, "emailDomain", domainProblem(o.emailDomain()));
        put(out, "adDomain", domainProblem(o.adDomain()));
        put(out, "hostnamePrefix", hostnamePrefixProblem(o.hostnamePrefix()));
        put(out, "serviceDeskName", textProblem("Service Desk name", o.serviceDeskName(), 60));
        put(out, "portalName", textProblem("Portal name", o.portalName(), 60));
        return out;
    }

    private static void put(Map<String, String> m, String k, String v) {
        if (v != null) m.put(k, v);
    }

    // ── identifier rules ─────────────────────────────────────────────────────────────────────

    static String esc(String s) {
        return s.replaceAll("[.*+?^${}()|\\[\\]\\\\]", "\\\\$0");
    }

    private static String lower(String s) {
        return s.toLowerCase(Locale.ROOT);
    }

    static String renameHost(String host, OrgIdentity from, OrgIdentity to) {
        Matcher m = Pattern.compile("^" + esc(from.hostnamePrefix()) + "-(.+)$", Pattern.CASE_INSENSITIVE | Pattern.DOTALL).matcher(host);
        return m.find() ? to.hostnamePrefix() + "-" + m.group(1) : null;
    }

    static String renameEmail(String email, OrgIdentity from, OrgIdentity to) {
        int at = email.lastIndexOf('@');
        if (at < 0 || !lower(email.substring(at + 1)).equals(lower(from.emailDomain()))) return null;
        return email.substring(0, at) + "@" + to.emailDomain();
    }

    static String renameDn(String dn, OrgIdentity from, OrgIdentity to) {
        String old = dcComponents(from.adDomain());
        if (!lower(dn).endsWith(lower(old))) return null;
        return dn.substring(0, dn.length() - old.length()) + dcComponents(to.adDomain());
    }

    static String renameOuPath(String path, OrgIdentity from, OrgIdentity to) {
        if (lower(path).equals(lower(from.adDomain()))) return to.adDomain();
        if (lower(path).startsWith(lower(from.adDomain()) + "/")) return to.adDomain() + path.substring(from.adDomain().length());
        return null;
    }

    private record Rule(String src, boolean caseInsensitive, UnaryOperator<String> to) {
    }

    /**
     * identifierReplacer: one left-to-right pass with every rule as an alternative, in priority order. Replaced text is
     * never scanned again. Asset tags (prefix-AST-n) are never touched.
     */
    static UnaryOperator<String> identifierReplacer(OrgIdentity from, OrgIdentity to, Map<String, String> hostRenames) {
        List<Rule> rules = new ArrayList<>();
        List<String> hosts = new ArrayList<>(hostRenames.keySet());
        hosts.sort(Comparator.comparingInt(String::length).reversed());
        if (!hosts.isEmpty()) {
            String alt = String.join("|", hosts.stream().map(OrganizationMigrationService::esc).toList());
            rules.add(new Rule("(?<![A-Za-z0-9-])(?:" + alt + ")(?![A-Za-z0-9-])", true,
                    m -> keepCase(m, hostRenames.getOrDefault(m.toUpperCase(Locale.ROOT), m))));
        }
        if (!lower(from.hostnamePrefix()).equals(lower(to.hostnamePrefix()))) {
            rules.add(new Rule("(?<![A-Za-z0-9-])" + esc(from.hostnamePrefix()) + "-(?!AST-\\d)(?=[A-Za-z0-9])", true,
                    m -> keepCase(m, to.hostnamePrefix() + "-")));
        }
        if (!lower(from.adDomain()).equals(lower(to.adDomain()))) {
            String dc = dcComponents(to.adDomain());
            rules.add(new Rule(esc(dcComponents(from.adDomain())), true, m -> dc));
        }
        if (!lower(from.emailDomain()).equals(lower(to.emailDomain()))) {
            rules.add(new Rule("(?<=@)" + esc(from.emailDomain()) + "(?![A-Za-z0-9-])", true, m -> to.emailDomain()));
        }
        List<String[]> domains = new ArrayList<>();
        for (String[] pair : List.of(new String[] {from.adDomain(), to.adDomain()}, new String[] {from.emailDomain(), to.emailDomain()})) {
            if (!lower(pair[0]).equals(lower(pair[1]))) domains.add(pair);
        }
        domains.sort(Comparator.comparingInt((String[] p) -> p[0].length()).reversed());
        for (String[] p : domains) {
            rules.add(new Rule("(?<![A-Za-z0-9-])" + esc(p[0]) + "(?![A-Za-z0-9-])", true, m -> p[1]));
        }
        for (String k : List.of("name", "serviceDeskName", "portalName")) {
            String a = get(from, k);
            String b = get(to, k);
            if (!a.equals(b)) rules.add(new Rule("(?<![A-Za-z0-9])" + esc(a) + "(?![A-Za-z0-9])", false, m -> b));
        }
        if (!from.shortName().equals(to.shortName())) {
            rules.add(new Rule("(?<![A-Za-z0-9-])" + esc(from.shortName()) + "(?![A-Za-z0-9_-])", false, m -> to.shortName()));
        }
        if (rules.isEmpty()) return s -> s;
        StringBuilder combined = new StringBuilder();
        for (Rule r : rules) {
            if (!combined.isEmpty()) combined.append('|');
            combined.append('(').append(r.src()).append(')');
        }
        Pattern all = Pattern.compile(combined.toString(), Pattern.CASE_INSENSITIVE | Pattern.UNICODE_CASE);
        List<Pattern> exact = rules.stream().map(r -> r.caseInsensitive() ? null : Pattern.compile("^(?:" + r.src() + ")$")).toList();
        return text -> {
            Matcher m = all.matcher(text);
            StringBuilder out = new StringBuilder();
            int last = 0;
            while (m.find()) {
                String hit = m.group();
                String repl = hit;
                for (int i = 0; i < rules.size(); i++) {
                    if (m.group(i + 1) != null) {
                        // Case-sensitive rules stay case-sensitive inside the combined case-insensitive pattern.
                        if (exact.get(i) == null || exact.get(i).matcher(hit).matches()) repl = rules.get(i).to().apply(hit);
                        break;
                    }
                }
                out.append(text, last, m.start()).append(repl);
                last = m.end();
            }
            return last == 0 ? text : out.append(text, last, text.length()).toString();
        };
    }

    private static String keepCase(String src, String out) {
        return src.equals(src.toLowerCase(Locale.ROOT)) ? out.toLowerCase(Locale.ROOT) : out;
    }

    // ── plan ─────────────────────────────────────────────────────────────────────────────────

    private UUID env() {
        return EnvironmentContext.require();
    }

    private List<Map<String, Object>> rows(String sql) {
        return jdbc.sql(sql).param(env()).query().listOfRows();
    }

    private static String str(Map<String, Object> r, String col) {
        Object v = r.get(col);
        return v == null ? null : v.toString();
    }

    /** The normalized target: domains in lower case, the prefix in upper case (planMigration). */
    public static OrgIdentity normalize(OrgIdentity t) {
        return new OrgIdentity(t.name(), t.shortName(), t.emailDomain() == null ? "" : lower(t.emailDomain().trim()),
                t.adDomain() == null ? "" : lower(t.adDomain().trim()), t.hostnamePrefix() == null ? "" : t.hostnamePrefix().trim().toUpperCase(Locale.ROOT),
                t.serviceDeskName(), t.portalName());
    }

    /** Read-only: everything the migration would change, conflicts, and what stays as it is (planMigration). */
    public Plan plan(OrgIdentity target) {
        OrgConfig fromConfig = organization.load();
        OrgIdentity from = identityOf(fromConfig);
        OrgIdentity to = normalize(target);
        List<FieldChange> changes = new ArrayList<>();
        List<String> conflicts = new ArrayList<>();
        List<String> notMigrated = new ArrayList<>();
        Change change = (model, id, field, a, b) -> {
            if (a != null && b != null && !a.equals(b)) changes.add(new FieldChange(model, id, field, a, b));
        };
        identityProblems(to).forEach((f, p) -> conflicts.add(f + ": " + p));
        boolean noop = IDENTITY_FIELDS.stream().allMatch(f -> java.util.Objects.equals(get(from, f), get(to, f)));

        // Computers and servers.
        Map<String, String> hostRenames = new LinkedHashMap<>();
        var devices = rows("SELECT id, hostname FROM device WHERE environment_id = ? ORDER BY id");
        var servers = rows("SELECT id, name, notes FROM network_resource WHERE environment_id = ? ORDER BY id");
        var reservations = rows("SELECT id, reserved_hostname, asset_tag FROM asset WHERE environment_id = ? AND reserved_hostname IS NOT NULL ORDER BY id");
        Map<String, String> finalNames = new HashMap<>();
        for (var d : devices) {
            String host = str(d, "hostname");
            String next = renameHost(host, from, to);
            if (next != null) {
                hostRenames.put(host.toUpperCase(Locale.ROOT), next);
                change.add("Device", str(d, "id"), "hostname", host, next);
                if (next.length() > MAX_HOSTNAME_LENGTH) conflicts.add(host + " → " + next + " is longer than " + MAX_HOSTNAME_LENGTH + " characters.");
            } else if (!from.hostnamePrefix().equals(to.hostnamePrefix())) {
                notMigrated.add("Computer " + host + ": not named with the " + from.hostnamePrefix() + "- prefix, left as it is.");
            }
            claim(finalNames, conflicts, next != null ? next : host, "computer " + host);
        }
        for (var r : servers) {
            String name = str(r, "name");
            String next = renameHost(name, from, to);
            if (next != null) {
                hostRenames.put(name.toUpperCase(Locale.ROOT), next);
                change.add("NetworkResource", str(r, "id"), "name", name, next);
                if (next.length() > MAX_HOSTNAME_LENGTH) conflicts.add(name + " → " + next + " is longer than " + MAX_HOSTNAME_LENGTH + " characters.");
            }
            claim(finalNames, conflicts, next != null ? next : name, "network resource " + name);
        }
        for (var a : reservations) {
            String reserved = str(a, "reserved_hostname");
            String next = renameHost(reserved, from, to);
            if (next != null) {
                hostRenames.put(reserved.toUpperCase(Locale.ROOT), next);
                change.add("Asset", str(a, "id"), "reservedHostname", reserved, next);
            }
            // A reservation names a computer that doesn't exist yet; it must not collide with one that does.
            String fin = (next != null ? next : reserved).toUpperCase(Locale.ROOT);
            String owner = finalNames.get(fin);
            if (owner != null && !owner.startsWith("reservation")) {
                conflicts.add("Reserved name " + fin + " (" + str(a, "asset_tag") + ") would collide with " + owner + ".");
            }
        }
        UnaryOperator<String> replace = identifierReplacer(from, to, hostRenames);

        // People: mail/UPN, DN.
        var employees = rows("SELECT id, username, email, ad_distinguished_name, office_location FROM employee WHERE environment_id = ? ORDER BY id");
        Map<String, String> emailOwners = new HashMap<>();
        int employeeIdentities = 0;
        int emailAddresses = 0;
        int distinguishedNames = 0;
        int officeLocations = 0;
        for (var e : employees) {
            String mail = str(e, "email");
            String dnOld = str(e, "ad_distinguished_name");
            String email = renameEmail(mail, from, to);
            String dn = dnOld != null ? renameDn(dnOld, from, to) : null;
            if (email != null && !email.equals(mail)) emailAddresses++;
            else if (email == null && !from.emailDomain().equals(to.emailDomain())) {
                notMigrated.add("Employee " + str(e, "username") + ": e-mail " + mail + " isn't in " + from.emailDomain() + ", left as it is.");
            }
            if (dn != null && !dn.equals(dnOld)) distinguishedNames++;
            else if (dnOld != null && dn == null && !from.adDomain().equals(to.adDomain())) {
                notMigrated.add("Employee " + str(e, "username") + ": distinguished name isn't under " + dcComponents(from.adDomain()) + ", left as it is.");
            }
            change.add("Employee", str(e, "id"), "email", mail, email);
            change.add("Employee", str(e, "id"), "adDistinguishedName", dnOld, dn);
            String office = str(e, "office_location");
            if (office != null) {
                String next = replace.apply(office);
                if (!next.equals(office)) officeLocations++;
                change.add("Employee", str(e, "id"), "officeLocation", office, next);
            }
            if ((email != null && !email.equals(mail)) || (dn != null && !dn.equals(dnOld))) employeeIdentities++;
            String finalEmail = lower(email != null ? email : mail);
            String prev = emailOwners.get(finalEmail);
            if (prev != null) conflicts.add("E-mail conflict: " + finalEmail + " would belong to both " + prev + " and " + str(e, "username") + ".");
            emailOwners.put(finalEmail, str(e, "username"));
        }

        // Directory: OUs.
        Set<String> ouFinal = new java.util.HashSet<>();
        int organizationalUnits = 0;
        for (var u : rows("SELECT id, path FROM organizational_unit WHERE environment_id = ? ORDER BY id")) {
            String path = str(u, "path");
            String next = renameOuPath(path, from, to);
            if (next != null && !next.equals(path)) organizationalUnits++;
            else if (next == null && !from.adDomain().equals(to.adDomain())) notMigrated.add("OU " + path + ": not under " + from.adDomain() + ", left as it is.");
            change.add("OrganizationalUnit", str(u, "id"), "path", path, next);
            String key = lower(next != null ? next : path);
            if (!ouFinal.add(key)) conflicts.add("OU path conflict: " + (next != null ? next : path) + ".");
        }

        // Current-state text: exact identifiers only.
        Text text = (model, sql, fields) -> {
            int n = 0;
            for (var r : rows(sql)) {
                boolean touched = false;
                for (String f : fields) {
                    String v = str(r, column(f));
                    if (v == null) continue;
                    String next = replace.apply(v);
                    if (!next.equals(v)) {
                        change.add(model, str(r, "id"), f, v, next);
                        touched = true;
                    }
                }
                if (touched) n++;
            }
            return n;
        };
        int fileShares = text.run("FileShare", "SELECT id, server, unc_path, description FROM file_share WHERE environment_id = ? ORDER BY id", List.of("server", "uncPath", "description"));
        int driveMaps = text.run("DriveMapping", "SELECT id, unc_path FROM drive_mapping WHERE environment_id = ? ORDER BY id", List.of("uncPath"))
                + text.run("Employee", "SELECT id, gpo_drives_json FROM employee WHERE environment_id = ? AND gpo_drives_json IS NOT NULL ORDER BY id", List.of("gpoDrivesJson"));
        int monitoredDevices = text.run("MonitorDevice", "SELECT id, name, site FROM monitor_device WHERE environment_id = ? ORDER BY id", List.of("name", "site"));
        int groupDescriptions = text.run("SecurityGroup", "SELECT id, description FROM security_group WHERE environment_id = ? ORDER BY id", List.of("description"));
        int groupPolicies = text.run("GroupPolicyObject", "SELECT id, settings_json FROM group_policy_object WHERE environment_id = ? ORDER BY id", List.of("settingsJson"));
        int certificates = text.run("InfraCertificate", "SELECT id, subject FROM infra_certificate WHERE environment_id = ? ORDER BY id", List.of("subject"));
        text.run("NetworkResource", "SELECT id, notes FROM network_resource WHERE environment_id = ? ORDER BY id", List.of("notes"));
        int assetLoc = text.run("Asset", "SELECT id, location FROM asset WHERE environment_id = ? ORDER BY id", List.of("location"));
        int printerLoc = text.run("Printer", "SELECT id, location, shared_as FROM printer WHERE environment_id = ? ORDER BY id", List.of("location", "sharedAs"));
        int localAccounts = text.run("LocalUser", "SELECT id, full_name FROM local_user WHERE environment_id = ? ORDER BY id", List.of("fullName"));
        int catalog = text.run("SoftwareCatalogApp", "SELECT id, name, publisher, description FROM software_catalog_app WHERE environment_id = ? ORDER BY id", List.of("name", "publisher", "description"));
        int installs = text.run("SoftwareInstallation", "SELECT id, app_name FROM software_installation WHERE environment_id = ? ORDER BY id", List.of("appName"));
        int entApps = text.run("EnterpriseApp", "SELECT id, publisher FROM enterprise_app WHERE environment_id = ? ORDER BY id", List.of("publisher"));
        int registryValues = text.run("RegistryValue", "SELECT id, path, data FROM registry_value WHERE environment_id = ? ORDER BY id", List.of("path", "data"));
        List<String> kbFields = List.of("symptoms", "prerequisites", "procedure", "commands", "expectedResults", "alternatives", "escalationCriteria");
        int knowledgeArticles = text.run("KnowledgeArticle",
                "SELECT id, symptoms, prerequisites, procedure, commands, expected_results, alternatives, escalation_criteria FROM knowledge_article WHERE environment_id = ? ORDER BY id",
                kbFields);
        for (var a : rows("SELECT article_id, title FROM knowledge_article WHERE environment_id = ? ORDER BY id")) {
            String title = str(a, "title");
            if (!replace.apply(title).equals(title)) {
                notMigrated.add("Knowledge article " + str(a, "article_id") + " title \"" + title + "\" names the old organization; titles are kept (they identify the article).");
            }
        }

        // Open tickets: machine metadata is current; the text the requester wrote is history.
        int openTicketMetadata = text.run("Ticket", "SELECT id, scenario_data_json FROM ticket WHERE environment_id = ? AND " + OPEN_TICKET + " ORDER BY id",
                List.of("scenarioDataJson"));
        List<Object[]> oldTokens = new ArrayList<>();
        // Only names that actually change (with an unchanged prefix a computer maps to itself: no note for that).
        hostRenames.forEach((a, b) -> {
            if (!a.equalsIgnoreCase(b)) oldTokens.add(new Object[] {Pattern.compile("(?<![A-Za-z0-9-])" + esc(a) + "(?![A-Za-z0-9-])", Pattern.CASE_INSENSITIVE), a, b});
        });
        if (!from.emailDomain().equals(to.emailDomain())) {
            oldTokens.add(new Object[] {Pattern.compile("@" + esc(from.emailDomain()) + "\\b", Pattern.CASE_INSENSITIVE), "@" + from.emailDomain(), "@" + to.emailDomain()});
        }
        if (!from.adDomain().equals(to.adDomain())) {
            oldTokens.add(new Object[] {Pattern.compile("(?<![A-Za-z0-9.-])" + esc(from.adDomain()) + "\\b", Pattern.CASE_INSENSITIVE), from.adDomain(), to.adDomain()});
        }
        List<TicketNote> ticketNotes = new ArrayList<>();
        var open = rows("SELECT id, number, short_description, description FROM ticket WHERE environment_id = ? AND " + OPEN_TICKET + " ORDER BY id");
        for (var t : open) {
            String body = str(t, "short_description") + "\n" + str(t, "description");
            List<List<String>> mappings = new ArrayList<>();
            for (Object[] tok : oldTokens) {
                if (((Pattern) tok[0]).matcher(body).find()) mappings.add(List.of((String) tok[1], (String) tok[2]));
            }
            if (!mappings.isEmpty()) ticketNotes.add(new TicketNote(str(t, "id"), str(t, "number"), mappings));
        }

        Map<String, Long> historyKept = new LinkedHashMap<>();
        historyKept.put("auditEvents", count("audit_event", "true"));
        historyKept.put("eventLogEntries", count("event_log_entry", "true"));
        historyKept.put("ticketComments", count("ticket_comment", "true"));
        historyKept.put("ticketActivities", count("ticket_activity", "true"));
        historyKept.put("signInLogs", count("sign_in_log", "true"));
        historyKept.put("closedOrArchivedTickets", count("ticket", "NOT (" + OPEN_TICKET + ")"));
        historyKept.put("openTicketTexts", (long) open.size());
        historyKept.put("assetTags", count("asset", "true"));
        if (!from.hostnamePrefix().equals(to.hostnamePrefix())) {
            notMigrated.add("Asset tags (" + historyKept.get("assetTags") + ") keep their printed values; new assets are tagged " + to.hostnamePrefix()
                    + "-AST-… continuing the same number sequence.");
        }
        notMigrated.add("History is kept as written (audit events, event logs, ticket text and comments, sign-in logs, session summaries); those rows still point at the same people and computers by id.");

        Map<String, Integer> counts = new LinkedHashMap<>();
        counts.put("employeeIdentities", employeeIdentities);
        counts.put("emailAddresses", emailAddresses);
        counts.put("userPrincipalNames", emailAddresses); // UPN = mail address in this tenant
        counts.put("distinguishedNames", distinguishedNames);
        counts.put("organizationalUnits", organizationalUnits);
        counts.put("directoryRecords", emailAddresses + distinguishedNames + organizationalUnits);
        int computers = (int) changes.stream().filter(c -> c.model().equals("Device") && c.field().equals("hostname")).count();
        int serverNames = (int) changes.stream().filter(c -> c.model().equals("NetworkResource") && c.field().equals("name")).count();
        int reserved = (int) changes.stream().filter(c -> c.field().equals("reservedHostname")).count();
        counts.put("computerHostnames", computers);
        counts.put("serverNames", serverNames);
        counts.put("reservations", reserved);
        // Every place a computer is referred to by name.
        counts.put("deviceReferences", computers + serverNames + reserved + fileShares + driveMaps + monitoredDevices + groupPolicies + openTicketMetadata + registryValues);
        counts.put("fileShares", fileShares);
        counts.put("driveMaps", driveMaps);
        counts.put("monitoredDevices", monitoredDevices);
        counts.put("groupDescriptions", groupDescriptions);
        counts.put("groupPolicies", groupPolicies);
        counts.put("certificates", certificates);
        counts.put("locations", officeLocations + assetLoc + printerLoc);
        counts.put("localAccounts", localAccounts);
        counts.put("softwareRecords", catalog + installs + entApps);
        counts.put("registryValues", registryValues);
        counts.put("knowledgeArticles", knowledgeArticles);
        counts.put("openTicketMetadata", openTicketMetadata);
        counts.put("openTicketsNoted", ticketNotes.size());
        counts.put("totalFieldChanges", changes.size());

        return new Plan(fromConfig, to, noop, new ArrayList<>(new LinkedHashSet<>(conflicts)), notMigrated, counts, hostRenames, changes, ticketNotes, historyKept);
    }

    @FunctionalInterface
    private interface Change {
        void add(String model, String id, String field, String a, String b);
    }

    @FunctionalInterface
    private interface Text {
        int run(String model, String sql, List<String> fields);
    }

    private static void claim(Map<String, String> finalNames, List<String> conflicts, String name, String owner) {
        String key = name.toUpperCase(Locale.ROOT);
        String prev = finalNames.get(key);
        if (prev != null && !prev.equals(owner)) conflicts.add("Name conflict: " + name + " would belong to both " + prev + " and " + owner + ".");
        finalNames.put(key, owner);
    }

    /** camelCase field → snake_case column (the generated schema's rule). */
    static String column(String field) {
        return field.replaceAll("([a-z0-9])([A-Z])", "$1_$2").toLowerCase(Locale.ROOT);
    }

    private long count(String table, String where) {
        return jdbc.sql("SELECT count(*) FROM " + table + " WHERE environment_id = ? AND " + where).param(env()).query(Long.class).single();
    }

    // ── apply ────────────────────────────────────────────────────────────────────────────────

    private String hash(String sql) {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            for (var row : rows(sql)) md.update(row.toString().getBytes(StandardCharsets.UTF_8));
            return HexFormat.of().formatHex(md.digest());
        } catch (java.security.NoSuchAlgorithmException e) {
            throw new IllegalStateException(e);
        }
    }

    /** Invariants that must be identical before and after: ids, passwords, roles, relationships. */
    private Map<String, String> fingerprint() {
        Map<String, String> f = new LinkedHashMap<>();
        f.put("operators", hash("SELECT id, username, password_hash, role, employee_id, staff_employee_id, disabled_at, deleted_at FROM sim_operator WHERE environment_id = ? ORDER BY id"));
        f.put("employees", hash("SELECT id, username, employee_number, entra_object_id, ad_enabled, organizational_unit_id, manager_id, department_id FROM employee WHERE environment_id = ? ORDER BY id"));
        f.put("devices", hash("SELECT id, assigned_employee_id, intune_enrolled, entra_device_enabled, domain_joined, organizational_unit_id FROM device WHERE environment_id = ? ORDER BY id"));
        f.put("assets", hash("SELECT id, asset_tag, serial_number, device_id, assigned_employee_id, status FROM asset WHERE environment_id = ? ORDER BY id"));
        f.put("memberships", hash("SELECT employee_id, group_id FROM group_membership WHERE environment_id = ? ORDER BY employee_id, group_id"));
        f.put("licenses", hash("SELECT id, employee_id, license_id FROM license_assignment WHERE environment_id = ? ORDER BY id"));
        f.put("tickets", hash("SELECT id, number, status, assigned_technician_id, requesting_employee_id, affected_device_id, short_description, description, resolution_notes FROM ticket WHERE environment_id = ? ORDER BY id"));
        f.put("incidents", hash("SELECT id, status, root_check, root_cause_summary, identified_cause FROM major_incident WHERE environment_id = ? ORDER BY id"));
        f.put("workOrders", hash("SELECT * FROM repair_work_order WHERE environment_id = ? ORDER BY id"));
        f.put("sessions", hash("SELECT id, status, summary_json FROM simulation_session WHERE environment_id = ? ORDER BY id"));
        return f;
    }

    private Map<String, Long> tableCounts() {
        Map<String, Long> c = new LinkedHashMap<>();
        for (String[] t : new String[][] {{"employees", "employee"}, {"devices", "device"}, {"assets", "asset"}, {"tickets", "ticket"}, {"operators", "sim_operator"},
                {"licenseAssignments", "license_assignment"}, {"groupMemberships", "group_membership"}, {"networkResources", "network_resource"},
                {"organizationalUnits", "organizational_unit"}, {"knowledgeArticles", "knowledge_article"}, {"majorIncidents", "major_incident"},
                {"workOrders", "repair_work_order"}, {"sessions", "simulation_session"}}) {
            c.put(t[0], count(t[1], "true"));
        }
        return c;
    }

    private static MigrationException fail(String msg) {
        return new MigrationException("Verification failed, nothing was changed: " + msg);
    }

    private static String json(Object o) {
        return JSON.writeValueAsString(o);
    }

    private static Map<String, String> identityMap(OrgIdentity o) {
        Map<String, String> m = new LinkedHashMap<>();
        for (String f : IDENTITY_FIELDS) m.put(f, get(o, f));
        return m;
    }

    /**
     * Applies the migration and verifies it, inside the caller's transaction (applyMigration). Throws MigrationException
     * on conflicts or failed verification; the caller's transaction then rolls back.
     *
     * @param backupRef what was saved first (the safety snapshot), recorded with the migration
     */
    public ApplyResult apply(OrgIdentity target, String backupRef, String backupSha256, String ranBy) {
        Instant now = Instant.now();
        UUID env = env();
        // Lock the organization row first, so nothing else can migrate between planning and commit.
        jdbc.sql("""
                INSERT INTO organization_settings (environment_id, id, name, short_name, email_domain, ad_domain, hostname_prefix, service_desk_name,
                  portal_name, former_json, revision, updated_at)
                VALUES (?, 'org', ?, ?, ?, ?, ?, ?, ?, '[]', 0, ?) ON CONFLICT DO NOTHING""")
                .params(env, OrganizationService.DEFAULT_ORG.name(), OrganizationService.DEFAULT_ORG.shortName(), OrganizationService.DEFAULT_ORG.emailDomain(),
                        OrganizationService.DEFAULT_ORG.adDomain(), OrganizationService.DEFAULT_ORG.hostnamePrefix(), OrganizationService.DEFAULT_ORG.serviceDeskName(),
                        OrganizationService.DEFAULT_ORG.portalName(), Timestamp.from(now))
                .update();
        jdbc.sql("SELECT id FROM organization_settings WHERE environment_id = ? AND id = 'org' FOR UPDATE").param(env).query(String.class).single();

        Plan plan = plan(target);
        if (plan.noop()) throw new MigrationException("Nothing to migrate: the new identity is the same as the current one.");
        if (!plan.conflicts().isEmpty()) throw new MigrationException("Conflicts:\n- " + String.join("\n- ", plan.conflicts()));
        Map<String, Long> countsBefore = tableCounts();
        Map<String, String> printBefore = fingerprint();
        long auditBefore = count("audit_event", "true");
        String auditHistoryBefore = hash("SELECT id, details, target_id, related_id FROM audit_event WHERE environment_id = ? ORDER BY id");
        String commentHistoryBefore = hash("SELECT id, body FROM ticket_comment WHERE environment_id = ? ORDER BY id");

        // Unique columns go through a temporary value first, so the order of renames never matters.
        List<FieldChange> ordered = new ArrayList<>(plan.changes());
        ordered.sort(Comparator.comparingInt(c -> UPDATE_ORDER.indexOf(c.model())));
        for (FieldChange c : ordered) {
            if (UNIQUE.contains(c.model() + "." + c.field())) update(c, "~org-migrate~" + c.id() + "~" + c.field(), now);
        }
        for (FieldChange c : ordered) update(c, c.to(), now);

        // Internal notes on open tickets whose original text names an old identifier.
        Set<String> noteIds = new java.util.HashSet<>();
        String day = now.toString().substring(0, 10);
        for (TicketNote n : plan.ticketNotes()) {
            String id = Ids.newId();
            String mapped = String.join("; ", n.mappings().stream().map(m -> m.get(0) + " is now " + m.get(1)).toList());
            jdbc.sql("""
                    INSERT INTO ticket_comment (environment_id, id, ticket_id, author_type, author_name, body, visibility, created_at)
                    VALUES (?, ?, ?, 'SYSTEM', 'Organization migration', ?, 'INTERNAL', ?)""")
                    .params(env, id, n.ticketId(), "The organization was renamed from " + plan.from().name() + " to " + plan.to().name() + " on " + day
                            + ". This ticket's original text is kept as written; current names: " + mapped + ".", Timestamp.from(now))
                    .update();
            noteIds.add(id);
        }

        List<OrgIdentity> former = new ArrayList<>();
        former.add(identityOf(plan.from()));
        former.addAll(plan.from().former());
        List<Map<String, String>> formerOut = new ArrayList<>();
        for (OrgIdentity f : former) {
            Map<String, String> m = identityMap(f);
            if (!formerOut.contains(m)) formerOut.add(m);
            if (formerOut.size() == 10) break;
        }
        OrgIdentity to = plan.to();
        jdbc.sql("""
                UPDATE organization_settings SET name = ?, short_name = ?, email_domain = ?, ad_domain = ?, hostname_prefix = ?, service_desk_name = ?,
                  portal_name = ?, former_json = ?, revision = ?, updated_at = ? WHERE environment_id = ? AND id = 'org'""")
                .params(to.name(), to.shortName(), to.emailDomain(), to.adDomain(), to.hostnamePrefix(), to.serviceDeskName(), to.portalName(),
                        json(formerOut), plan.from().revision() + 1, Timestamp.from(now), env)
                .update();
        String migrationId = Ids.newId();
        jdbc.sql("""
                INSERT INTO organization_migration (environment_id, id, started_at, finished_at, status, from_json, to_json, counts_json, backup_path, backup_sha256, ran_by)
                VALUES (?, ?, ?, ?, 'APPLIED', ?, ?, ?, ?, ?, ?)""")
                .params(env, migrationId, Timestamp.from(now), Timestamp.from(Instant.now()), json(identityMap(identityOf(plan.from()))), json(identityMap(to)),
                        json(plan.counts()), backupRef, backupSha256, ranBy)
                .update();
        String system = jdbc.sql("SELECT id FROM sim_operator WHERE environment_id = ? AND username = 'system.monitor'").param(env).query(String.class).optional()
                .or(() -> jdbc.sql("SELECT id FROM sim_operator WHERE environment_id = ? AND role = 'ADMIN' AND deleted_at IS NULL ORDER BY created_at LIMIT 1")
                        .param(env).query(String.class).optional())
                .orElse(null);
        String auditId = null;
        if (system != null) {
            auditId = Ids.newId();
            OrgConfig f = plan.from();
            jdbc.sql("""
                    INSERT INTO audit_event (environment_id, id, timestamp, actor_id, actor_name, action, target_type, target_id, details, success)
                    VALUES (?, ?, ?, ?, 'Organization migration', 'ORG_MIGRATION', 'Organization', ?, ?, true)""")
                    .params(env, auditId, Timestamp.from(now), system, migrationId,
                            f.name() + " (" + f.shortName() + ", " + f.adDomain() + ", " + f.hostnamePrefix() + "-) → " + to.name() + " (" + to.shortName() + ", "
                                    + to.adDomain() + ", " + to.hostnamePrefix() + "-): " + plan.counts().get("totalFieldChanges") + " field(s) changed; backup "
                                    + backupRef + "; run by " + ranBy)
                    .update();
        }

        // ── verification (still inside the transaction) ──
        List<String> verification = new ArrayList<>();
        Map<String, Long> countsAfter = tableCounts();
        for (var e : countsBefore.entrySet()) {
            if (!e.getValue().equals(countsAfter.get(e.getKey()))) throw fail(e.getKey() + ": " + e.getValue() + " before, " + countsAfter.get(e.getKey()) + " after");
        }
        verification.add("Record counts unchanged (" + String.join(", ", countsAfter.entrySet().stream().map(e -> e.getKey() + " " + e.getValue()).toList()) + ").");
        Map<String, String> printAfter = fingerprint();
        for (String k : printBefore.keySet()) {
            if (!printBefore.get(k).equals(printAfter.get(k))) throw fail(k + " changed (ids, passwords, roles and relationships must be identical)");
        }
        verification.add("Ids, password hashes, roles, ownership, licenses, group memberships, tickets, incidents, repairs and sessions identical.");
        if (count("audit_event", "true") != auditBefore + (system != null ? 1 : 0)) throw fail("audit history changed");
        String exceptAudit = auditId == null ? "" : " AND id <> '" + auditId.replace("'", "") + "'";
        if (!hash("SELECT id, details, target_id, related_id FROM audit_event WHERE environment_id = ?" + exceptAudit + " ORDER BY id").equals(auditHistoryBefore)) {
            throw fail("historical audit events were modified");
        }
        String exceptNotes = noteIds.isEmpty() ? "" : " AND id NOT IN (" + String.join(",", noteIds.stream().map(i -> "'" + i.replace("'", "") + "'").toList()) + ")";
        if (!hash("SELECT id, body FROM ticket_comment WHERE environment_id = ?" + exceptNotes + " ORDER BY id").equals(commentHistoryBefore)) {
            throw fail("historical ticket comments were modified");
        }
        verification.add("Historical audit events and ticket comments untouched (one ORG_MIGRATION event and " + noteIds.size() + " internal note(s) added).");
        boolean prefixChanged = !plan.from().hostnamePrefix().equals(to.hostnamePrefix());
        OrgIdentity fromId = identityOf(plan.from());
        List<String> hostnames = rows("SELECT hostname FROM device WHERE environment_id = ?").stream().map(r -> str(r, "hostname")).toList();
        List<String> staleHosts = hostnames.stream().filter(h -> prefixChanged && renameHost(h, fromId, to) != null).toList();
        if (!staleHosts.isEmpty()) throw fail("computers still under the old prefix: " + String.join(", ", staleHosts.stream().limit(5).toList()));
        List<String> staleServers = rows("SELECT name FROM network_resource WHERE environment_id = ?").stream().map(r -> str(r, "name"))
                .filter(n -> prefixChanged && renameHost(n, fromId, to) != null).toList();
        if (!staleServers.isEmpty()) throw fail("servers still under the old prefix: " + String.join(", ", staleServers));
        if (!lower(fromId.emailDomain()).equals(lower(to.emailDomain()))) {
            long stale = jdbc.sql("SELECT count(*) FROM employee WHERE environment_id = ? AND email LIKE ?").params(env, "%@" + fromId.emailDomain())
                    .query(Long.class).single();
            if (stale > 0) throw fail(stale + " e-mail address(es) still in " + fromId.emailDomain());
        }
        if (!lower(fromId.adDomain()).equals(lower(to.adDomain()))) {
            long staleOu = jdbc.sql("SELECT count(*) FROM organizational_unit WHERE environment_id = ? AND (path = ? OR path LIKE ?)")
                    .params(env, fromId.adDomain(), fromId.adDomain() + "/%").query(Long.class).single();
            if (staleOu > 0) throw fail(staleOu + " OU path(s) still under " + fromId.adDomain());
        }
        Set<String> upper = new java.util.HashSet<>();
        for (String h : hostnames) {
            if (!upper.add(h.toUpperCase(Locale.ROOT))) throw fail("duplicate computer names");
            if (h.length() > MAX_HOSTNAME_LENGTH) throw fail("a computer name exceeds 15 characters");
        }
        long brokenLinks = jdbc.sql("""
                SELECT count(*) FROM asset a WHERE a.environment_id = ? AND a.device_id IS NOT NULL
                  AND NOT EXISTS (SELECT 1 FROM device d WHERE d.environment_id = a.environment_id AND d.id = a.device_id)""").param(env).query(Long.class).single();
        if (brokenLinks > 0) throw fail(brokenLinks + " asset(s) lost their device link");
        verification.add(plan.counts().get("computerHostnames") + " computer(s) and " + plan.counts().get("serverNames") + " server(s) renamed; names unique and ≤ "
                + MAX_HOSTNAME_LENGTH + " characters; asset ↔ device links intact.");
        verification.add("Foreign keys: enforced by PostgreSQL within this environment (composite keys).");
        OrgConfig stored = organization.load();
        if (IDENTITY_FIELDS.stream().anyMatch(f -> !java.util.Objects.equals(get(identityOf(stored), f), get(to, f)))) throw fail("organization settings not stored");
        verification.add("Organization settings: " + stored.name() + " (" + stored.shortName() + "), revision " + stored.revision() + ".");
        return new ApplyResult(plan, migrationId, verification);
    }

    private void update(FieldChange c, String value, Instant now) {
        String table = TABLES.get(c.model());
        if (table == null) throw new IllegalStateException("unknown model " + c.model());
        String stamp = STAMPED.contains(c.model()) ? ", updated_at = ?" : "";
        var spec = jdbc.sql("UPDATE " + table + " SET " + column(c.field()) + " = ?" + stamp + " WHERE environment_id = ? AND id = ?");
        spec = stamp.isEmpty() ? spec.params(value, env(), c.id()) : spec.params(value, Timestamp.from(now), env(), c.id());
        int n = spec.update();
        if (n != 1) throw new MigrationException("Verification failed, nothing was changed: " + c.model() + " " + c.id() + " not found");
    }
}
