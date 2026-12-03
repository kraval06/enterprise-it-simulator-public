package io.mrta.simulator.policies;

import io.mrta.simulator.common.api.ApiException;
import io.mrta.simulator.common.ids.Ids;
import io.mrta.simulator.common.json.ApiJson;
import io.mrta.simulator.common.json.JsonConfig;
import io.mrta.simulator.common.tenancy.Db;
import io.mrta.simulator.domain.model.ConfigurationPolicy;
import io.mrta.simulator.domain.model.GPOLink;
import io.mrta.simulator.domain.model.GroupPolicyObject;
import io.mrta.simulator.domain.model.OrganizationalUnit;
import io.mrta.simulator.simaudit.SimAuditService;
import io.mrta.simulator.simidentity.SimActor;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/** Port of gpoService.ts and policyService.ts (Group Policy objects, OU links, drive map items, Intune policies). */
@Service
@Transactional(noRollbackFor = ApiException.class)
public class PolicyService {

    static final List<String> POLICY_TYPES = List.of("BITLOCKER", "DEFENDER", "FIREWALL", "WINDOWS_UPDATE", "PASSWORD", "DEVICE_COMPLIANCE", "APP_INSTALL", "SECURITY_BASELINE");
    private static final Pattern LETTER = Pattern.compile("^([A-Za-z]):?$");
    private static final Pattern UNC = Pattern.compile("^\\\\\\\\[^\\\\]+\\\\[^\\\\]+");

    private final Db db;
    private final SimAuditService audit;
    private final ApiJson json;

    public PolicyService(Db db, SimAuditService audit, ApiJson json) {
        this.db = db;
        this.audit = audit;
        this.json = json;
    }

    private String write(JsonNode v) {
        return json.mapper().writeValueAsString(v);
    }

    // ── Group Policy ──

    public ArrayNode listGpos() {
        ArrayNode out = json.mapper().createArrayNode();
        for (GroupPolicyObject g : db.list("from GroupPolicyObject g where g.environmentId = :env order by g.name, g.id", GroupPolicyObject.class)) {
            ObjectNode o = json.row(g);
            ArrayNode links = o.putArray("links");
            for (GPOLink l : db.list("from GPOLink l where l.environmentId = :env and l.gpoId = :g order by l.ouId, l.id", GPOLink.class, "g", g.getId())) {
                ObjectNode lo = json.row(l);
                OrganizationalUnit ou = db.find(OrganizationalUnit.class, l.getOuId());
                lo.set("ou", ou == null ? null : json.pick(ou, "id", "name", "path"));
                links.add(lo);
            }
            out.add(o);
        }
        return out;
    }

    public GroupPolicyObject createGpo(String name, String description, JsonNode settings, SimActor actor) {
        GroupPolicyObject g = db.persist(new GroupPolicyObject(Db.env(), Ids.newId()).setName(name).setDescription(description)
                .setSettingsJson(settings == null || settings.isNull() ? "{}" : write(settings)));
        audit.log(actor, "CREATE_GPO", "GroupPolicyObject", g.getId(), g.getName());
        return g;
    }

    private GroupPolicyObject gpo(String id) {
        GroupPolicyObject g = id == null ? null : db.find(GroupPolicyObject.class, id);
        if (g == null) throw ApiException.status(404, "Group Policy Object not found");
        return g;
    }

    private OrganizationalUnit ou(String id) {
        OrganizationalUnit ou = id == null ? null : db.find(OrganizationalUnit.class, id);
        if (ou == null) throw ApiException.status(404, "Organizational unit not found");
        return ou;
    }

    public GPOLink link(String gpoId, String ouId, SimActor actor) {
        GroupPolicyObject g = gpo(gpoId);
        OrganizationalUnit ou = ou(ouId);
        if (db.count("select count(l) from GPOLink l where l.environmentId = :env and l.gpoId = :g and l.ouId = :o", "g", gpoId, "o", ouId) > 0) {
            throw ApiException.status(400, g.getName() + " is already linked to " + ou.getPath() + ".");
        }
        GPOLink link = db.persist(new GPOLink(Db.env(), Ids.newId()).setGpoId(gpoId).setOuId(ouId));
        audit.log(actor, "LINK_GPO", "GroupPolicyObject", gpoId, "Linked \"" + g.getName() + "\" to OU \"" + ou.getPath() + "\"", true, ouId);
        return link;
    }

    public void unlink(String gpoId, String ouId, SimActor actor) {
        GroupPolicyObject g = gpo(gpoId);
        OrganizationalUnit ou = ou(ouId);
        GPOLink link = db.first("from GPOLink l where l.environmentId = :env and l.gpoId = :g and l.ouId = :o", GPOLink.class, "g", gpoId, "o", ouId).orElse(null);
        if (link == null) throw ApiException.status(404, g.getName() + " isn't linked to " + ou.getPath() + ".");
        db.remove(link);
        audit.log(actor, "UNLINK_GPO", "GroupPolicyObject", gpoId, "Unlinked \"" + g.getName() + "\" from OU \"" + ou.getPath() + "\"", true, ouId);
    }

    /** Simulated gpupdate /force: the GPOs linked to the OU and its parent, as gpresult would list them. */
    public ObjectNode gpupdate(String ouId) {
        OrganizationalUnit ou = ou(ouId);
        ObjectNode out = json.object().put("ouPath", ou.getPath());
        ArrayNode applied = out.putArray("appliedGpos");
        List<String> ous = new ArrayList<>(List.of(ou.getId()));
        if (ou.getParentId() != null && db.find(OrganizationalUnit.class, ou.getParentId()) != null) ous.add(ou.getParentId());
        for (String id : ous) {
            for (GPOLink l : db.list("from GPOLink l where l.environmentId = :env and l.ouId = :o order by l.id", GPOLink.class, "o", id)) {
                GroupPolicyObject g = db.find(GroupPolicyObject.class, l.getGpoId());
                applied.addObject().put("name", g.getName()).set("settings", json.mapper().readTree(g.getSettingsJson()));
            }
        }
        out.put("timestamp", JsonConfig.JS_ISO.format(Instant.now()));
        return out;
    }

    private JsonNode settingsOf(GroupPolicyObject g) {
        try {
            JsonNode s = json.mapper().readTree(g.getSettingsJson() == null || g.getSettingsJson().isEmpty() ? "{}" : g.getSettingsJson());
            return s == null ? json.object() : s;
        } catch (RuntimeException e) {
            return json.object();
        }
    }

    /** The Drive Maps preference items of a GPO. */
    public JsonNode driveMaps(String gpoId) {
        JsonNode drives = settingsOf(gpo(gpoId)).get("drives");
        return drives == null || drives.isNull() ? json.mapper().createArrayNode() : drives;
    }

    private static String fmt(String letter, String path, String group) {
        return letter + " " + path + (group != null && !group.isEmpty() ? " [" + group + "]" : "");
    }

    private static String text(JsonNode v) {
        return v == null || v.isNull() || v.isMissingNode() ? "" : v.isString() ? v.asString() : v.toString();
    }

    /** Replaces a GPO's drive map items (letter, \\server\share path, optional targeted group); errors are 400s. */
    public ArrayNode setDriveMaps(String gpoId, JsonNode items, SimActor actor) {
        GroupPolicyObject g = gpo(gpoId);
        ArrayNode clean = json.mapper().createArrayNode();
        for (JsonNode raw : items) {
            String rawLetter = text(raw.get("letter"));
            Matcher m = LETTER.matcher(rawLetter.strip());
            if (!m.find() || "ABCD".contains(m.group(1).toUpperCase(Locale.ROOT))) {
                throw ApiException.status(400, "\"" + (raw.has("letter") ? (raw.get("letter").isNull() ? "null" : rawLetter) : "undefined") + "\" isn't a usable drive letter (E: to Z:).");
            }
            String letter = m.group(1).toUpperCase(Locale.ROOT) + ":";
            for (JsonNode c : clean) if (c.path("letter").asString().equals(letter)) throw ApiException.status(400, letter + " is mapped twice in this policy.");
            String path = text(raw.get("path")).strip();
            if (!UNC.matcher(path).find()) throw ApiException.status(400, "\"" + path + "\" isn't a \\\\server\\share path.");
            String group = text(raw.get("group")).strip();
            if (group.isEmpty()) group = null;
            if (group != null && db.count("select count(s) from SecurityGroup s where s.environmentId = :env and s.name = :n", "n", group) == 0) {
                throw ApiException.status(400, "Item-level targeting: there's no group named " + group + ".");
            }
            ObjectNode c = clean.addObject().put("letter", letter).put("path", path);
            if (group == null) c.putNull("group");
            else c.put("group", group);
        }
        JsonNode before = driveMaps(gpoId);
        JsonNode settings = settingsOf(g);
        ObjectNode next = settings.isObject() ? ((ObjectNode) settings).deepCopy() : json.object();
        next.set("drives", clean);
        g.setSettingsJson(write(next)).setUpdatedAt(Instant.now());
        List<String> beforeFmt = new ArrayList<>();
        List<String> cleanFmt = new ArrayList<>();
        if (before.isArray()) {
            for (JsonNode b : before) {
                String l = b.path("letter").asString("");
                beforeFmt.add(fmt(l.replaceAll(":$", "") + ":", b.path("path").asString(""), b.hasNonNull("group") ? b.path("group").asString() : null));
            }
        }
        for (JsonNode c : clean) cleanFmt.add(fmt(c.path("letter").asString(), c.path("path").asString(), c.hasNonNull("group") ? c.path("group").asString() : null));
        List<String> changes = new ArrayList<>();
        for (String c : cleanFmt) if (!beforeFmt.contains(c)) changes.add("+" + c);
        for (int i = 0; i < beforeFmt.size(); i++) {
            if (!cleanFmt.contains(beforeFmt.get(i))) {
                JsonNode b = before.get(i);
                changes.add("-" + fmt(b.path("letter").asString(""), b.path("path").asString(""), b.hasNonNull("group") ? b.path("group").asString() : null));
            }
        }
        audit.log(actor, "GPO_DRIVE_MAPS", "GroupPolicyObject", gpoId, g.getName() + " drive maps: " + (changes.isEmpty() ? "no change" : String.join("; ", changes)));
        return clean;
    }

    // ── Intune configuration policies ──

    public List<ConfigurationPolicy> listPolicies() {
        return db.list("from ConfigurationPolicy p where p.environmentId = :env order by p.name, p.id", ConfigurationPolicy.class);
    }

    public ConfigurationPolicy createPolicy(String name, String type, String description, JsonNode settings, String assignedGroup, SimActor actor) {
        if (!POLICY_TYPES.contains(type)) throw ApiException.status(400, "type must be one of: " + String.join(", ", POLICY_TYPES));
        ConfigurationPolicy p = db.persist(new ConfigurationPolicy(Db.env(), Ids.newId()).setName(name).setType(type).setDescription(description)
                .setSettingsJson(settings == null || settings.isNull() ? "{}" : write(settings)).setAssignedGroup(assignedGroup));
        audit.log(actor, "CREATE_INTUNE_POLICY", "ConfigurationPolicy", p.getId(), p.getName());
        return p;
    }

    private ConfigurationPolicy policy(String id) {
        ConfigurationPolicy p = id == null ? null : db.find(ConfigurationPolicy.class, id);
        if (p == null) throw ApiException.status(404, "Policy not found");
        return p;
    }

    /** settings absent leaves the stored JSON unchanged (JSON.stringify(undefined)); null stores "null". */
    public ConfigurationPolicy updatePolicySettings(String id, JsonNode settings, SimActor actor) {
        ConfigurationPolicy p = policy(id);
        if (settings != null && !settings.isMissingNode()) p.setSettingsJson(write(settings));
        p.setUpdatedAt(Instant.now());
        audit.log(actor, "UPDATE_INTUNE_POLICY", "ConfigurationPolicy", id, p.getName() + " settings updated to " + p.getSettingsJson());
        return p;
    }

    public void deletePolicy(String id, SimActor actor) {
        ConfigurationPolicy p = policy(id);
        db.remove(p);
        audit.log(actor, "DELETE_INTUNE_POLICY", "ConfigurationPolicy", id, p.getName());
    }
}
