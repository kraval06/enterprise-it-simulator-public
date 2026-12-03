package io.mrta.simulator.organization;

import io.mrta.simulator.common.tenancy.EnvironmentContext;
import java.util.List;
import java.util.Map;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import tools.jackson.databind.json.JsonMapper;

/** Port of organizationService.readOrganization/loadOrganization: the simulated organization's identity. */
@Service
public class OrganizationService {

    public record OrgIdentity(String name, String shortName, String emailDomain, String adDomain, String hostnamePrefix,
            String serviceDeskName, String portalName) {
    }

    public record OrgConfig(String name, String shortName, String emailDomain, String adDomain, String hostnamePrefix,
            String serviceDeskName, String portalName, int revision, List<OrgIdentity> former) {
    }

    /**
     * src/lib/org.ts DEFAULT_ORG, used when the row is missing (as the legacy loadOrganization does): the neutral fictional
     * company. Existing environments keep the identity in their own organization_settings row.
     */
    static final OrgConfig DEFAULT_ORG = new OrgConfig("Northstar Technologies", "Northstar", "corp.northstar.test", "corp.northstar.test",
            "NST", "Northstar IT Service Desk", "Northstar IT Self-Service", 0, List.of());

    private static final JsonMapper JSON = JsonMapper.builder().build();
    private final JdbcClient jdbc;

    public OrganizationService(JdbcClient jdbc) {
        this.jdbc = jdbc;
    }

    @Transactional(readOnly = true)
    public OrgConfig load() {
        return jdbc.sql("""
                SELECT name, short_name, email_domain, ad_domain, hostname_prefix, service_desk_name, portal_name, revision, former_json
                FROM organization_settings WHERE environment_id = ? AND id = 'org'""").param(EnvironmentContext.require())
                .query((rs, i) -> new OrgConfig(rs.getString(1), rs.getString(2), rs.getString(3), rs.getString(4), rs.getString(5),
                        rs.getString(6), rs.getString(7), rs.getInt(8), former(rs.getString(9))))
                .optional().orElse(DEFAULT_ORG);
    }

    private static List<OrgIdentity> former(String json) {
        try {
            List<Map<String, Object>> raw = JSON.readValue(json, new tools.jackson.core.type.TypeReference<List<Map<String, Object>>>() {
            });
            return raw.stream().map(m -> new OrgIdentity(s(m, "name"), s(m, "shortName"), s(m, "emailDomain"), s(m, "adDomain"),
                    s(m, "hostnamePrefix"), s(m, "serviceDeskName"), s(m, "portalName"))).toList();
        } catch (RuntimeException e) {
            return List.of(); // the legacy configFromRow ignores an unreadable formerJson the same way
        }
    }

    private static String s(Map<String, Object> m, String k) {
        Object v = m.get(k);
        return v == null ? null : v.toString();
    }
}
