package io.mrta.simulator.organization;

import static io.mrta.simulator.support.BaselineFixture.ADMIN;
import static io.mrta.simulator.support.BaselineFixture.ADMIN_PASSWORD;
import static org.assertj.core.api.Assertions.assertThat;

import io.mrta.simulator.common.tenancy.EnvironmentContext;
import io.mrta.simulator.support.ApiClient;
import io.mrta.simulator.support.BaselineFixture;
import io.mrta.simulator.support.PostgresIntegrationTest;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.UUID;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.transaction.support.TransactionTemplate;

/** Environment customization: one environment renamed, verified, with a safety snapshot; nothing else touched. */
class EnvironmentCustomizationIT extends PostgresIntegrationTest {

    @Value("${local.server.port}")
    int port;

    @Autowired
    JdbcClient jdbc;

    @Autowired
    TransactionTemplate tx;

    ApiClient alice;
    ApiClient bob;
    String envA;
    String envB;

    @BeforeEach
    void setUp() {
        BaselineFixture.ensureInstalled(jdbc, tx);
        String suffix = UUID.randomUUID().toString().substring(0, 8);
        alice = new ApiClient(port);
        bob = new ApiClient(port);
        envA = alice.register("cust-a-" + suffix + "@example.test", "Alice", "correct horse battery");
        envB = bob.register("cust-b-" + suffix + "@example.test", "Bob", "another long password");
        seed(envA);
        seed(envB);
    }

    /**
     * A small organization that already has an identity (MRTA, corp.mrta.test), as an environment created before the
     * rebrand does; a new environment without a row would be Northstar Technologies.
     */
    private void seed(String env) {
        UUID e = UUID.fromString(env);
        try (var scope = EnvironmentContext.enter(e)) {
            tx.executeWithoutResult(s -> {
                jdbc.sql("""
                        INSERT INTO organization_settings (environment_id, id, name, short_name, email_domain, ad_domain, hostname_prefix, service_desk_name, portal_name)
                        VALUES (?, 'org', 'Metro Regional Transit Authority', 'MRTA', 'corp.mrta.test', 'corp.mrta.test', 'MRTA', 'MRTA IT Service Desk', 'MRTA IT Self-Service')""")
                        .param(e).update();
                jdbc.sql("INSERT INTO organizational_unit (environment_id, id, name, path) VALUES (?, 'ou1', 'Finance', 'corp.mrta.test/Finance')").param(e).update();
                jdbc.sql("""
                        INSERT INTO employee (environment_id, id, employee_number, first_name, last_name, display_name, job_title, email, username,
                          office_location, phone_extension, ad_distinguished_name)
                        VALUES (?, 'emp1', 'E0001', 'Jane', 'Doe', 'Jane Doe', 'Analyst', 'jane.doe@corp.mrta.test', 'jane.doe',
                          'MRTA Headquarters - Downtown Transit Center', '1001', 'CN=Jane Doe,OU=Finance,DC=corp,DC=mrta,DC=test')""").param(e).update();
                jdbc.sql("INSERT INTO device (environment_id, id, hostname) VALUES (?, 'dev1', 'MRTA-LT0148')").param(e).update();
                jdbc.sql("INSERT INTO device (environment_id, id, hostname) VALUES (?, 'dev2', 'LAB-PC01')").param(e).update();
            });
        }
    }

    private static Map<String, String> northstar(String prefix) {
        Map<String, String> m = new LinkedHashMap<>();
        m.put("name", "Northstar Logistics");
        m.put("shortName", "NST");
        m.put("emailDomain", "northstar.example");
        m.put("adDomain", "corp.northstar.example");
        m.put("hostnamePrefix", prefix);
        m.put("serviceDeskName", "NST IT Service Desk");
        m.put("portalName", "NST IT Self-Service");
        return m;
    }

    private String one(String env, String sql) {
        UUID e = UUID.fromString(env);
        try (var scope = EnvironmentContext.enter(e)) {
            return tx.execute(s -> jdbc.sql(sql).param(e).query(String.class).single());
        }
    }

    private String url(String env, String action) {
        return "/api/v1/environments/" + env + "/customization/" + action;
    }

    @Test
    void previewWritesNothingAndApplyRenamesOnlyThatEnvironment() {
        var preview = alice.post(url(envA, "preview"), northstar("nst"));
        assertThat(preview.status()).isEqualTo(200);
        assertThat(preview.json().get("noop").asBoolean()).isFalse();
        assertThat(preview.json().get("conflicts").size()).isZero();
        assertThat(preview.json().get("to").get("hostnamePrefix").asString()).isEqualTo("NST"); // normalized
        assertThat(preview.json().get("counts").get("computerHostnames").asInt()).isEqualTo(1);
        assertThat(preview.json().get("counts").get("emailAddresses").asInt()).isEqualTo(1);
        assertThat(one(envA, "SELECT hostname FROM device WHERE environment_id = ? AND id = 'dev1'")).isEqualTo("MRTA-LT0148");

        assertThat(alice.simSignIn(envA, ADMIN, ADMIN_PASSWORD).status()).isEqualTo(200);
        var applied = alice.post(url(envA, "apply"), northstar("NST"));
        assertThat(applied.status()).isEqualTo(200);
        assertThat(applied.json().get("verification").size()).isGreaterThanOrEqualTo(4);

        assertThat(one(envA, "SELECT hostname FROM device WHERE environment_id = ? AND id = 'dev1'")).isEqualTo("NST-LT0148");
        assertThat(one(envA, "SELECT hostname FROM device WHERE environment_id = ? AND id = 'dev2'")).isEqualTo("LAB-PC01");
        assertThat(one(envA, "SELECT email FROM employee WHERE environment_id = ? AND id = 'emp1'")).isEqualTo("jane.doe@northstar.example");
        assertThat(one(envA, "SELECT ad_distinguished_name FROM employee WHERE environment_id = ? AND id = 'emp1'"))
                .isEqualTo("CN=Jane Doe,OU=Finance,DC=corp,DC=northstar,DC=example");
        assertThat(one(envA, "SELECT office_location FROM employee WHERE environment_id = ? AND id = 'emp1'")).isEqualTo("NST Headquarters - Downtown Transit Center");
        assertThat(one(envA, "SELECT path FROM organizational_unit WHERE environment_id = ? AND id = 'ou1'")).isEqualTo("corp.northstar.example/Finance");
        assertThat(one(envA, "SELECT name || '|' || revision FROM organization_settings WHERE environment_id = ?")).isEqualTo("Northstar Logistics|1");
        assertThat(one(envA, "SELECT count(*)::text FROM audit_event WHERE environment_id = ? AND action = 'ORG_MIGRATION'")).isEqualTo("1");
        assertThat(one(envA, "SELECT backup_path FROM organization_migration WHERE environment_id = ?")).startsWith("safety snapshot ");

        // The branding endpoint and the snapshot list reflect it; simulated sessions were fenced.
        assertThat(alice.get("/api/v1/environments/" + envA + "/articles").status()).isEqualTo(401);
        var snaps = alice.get("/api/v1/environments/" + envA + "/snapshots").json();
        assertThat(snaps.toString()).contains("SAFETY").contains("Before renaming to Northstar Logistics");

        // Bob's environment is untouched.
        assertThat(one(envB, "SELECT hostname FROM device WHERE environment_id = ? AND id = 'dev1'")).isEqualTo("MRTA-LT0148");
        assertThat(one(envB, "SELECT email FROM employee WHERE environment_id = ? AND id = 'emp1'")).isEqualTo("jane.doe@corp.mrta.test");

        // Restoring the safety snapshot undoes it.
        String safety = null;
        for (var s : snaps) if (s.get("kind").asString().equals("SAFETY")) safety = s.get("id").asString();
        assertThat(alice.post("/api/v1/environments/" + envA + "/snapshots/" + safety + "/restore", Map.of()).status()).isEqualTo(200);
        assertThat(one(envA, "SELECT hostname FROM device WHERE environment_id = ? AND id = 'dev1'")).isEqualTo("MRTA-LT0148");
    }

    @Test
    void refusesInvalidNoopForeignAndConflictingRequests() {
        // Invalid identity: conflicts are listed by the preview and apply refuses.
        Map<String, String> bad = northstar("NORTHSTAR1");
        bad.put("emailDomain", "Not A Domain");
        var preview = alice.post(url(envA, "preview"), bad);
        assertThat(preview.status()).isEqualTo(200);
        assertThat(preview.json().get("conflicts").toString()).contains("hostnamePrefix").contains("emailDomain");
        assertThat(alice.post(url(envA, "apply"), bad).status()).isEqualTo(409);

        // Same identity: nothing to do.
        Map<String, String> same = new LinkedHashMap<>(Map.of("name", "Metro Regional Transit Authority", "shortName", "MRTA", "emailDomain", "corp.mrta.test",
                "adDomain", "corp.mrta.test", "hostnamePrefix", "MRTA", "serviceDeskName", "MRTA IT Service Desk", "portalName", "MRTA IT Self-Service"));
        assertThat(alice.post(url(envA, "apply"), same).status()).isEqualTo(409);

        // A computer whose new name would collide with an existing one.
        UUID e = UUID.fromString(envA);
        try (var scope = EnvironmentContext.enter(e)) {
            tx.executeWithoutResult(s -> jdbc.sql("INSERT INTO device (environment_id, id, hostname) VALUES (?, 'dev3', 'NST-LT0148')").param(e).update());
        }
        var collide = alice.post(url(envA, "preview"), northstar("NST"));
        assertThat(collide.json().get("conflicts").toString()).contains("Name conflict: NST-LT0148");
        assertThat(alice.post(url(envA, "apply"), northstar("NST")).status()).isEqualTo(409);

        // Another trainee's environment: not found, and nothing changed anywhere.
        assertThat(bob.post(url(envA, "preview"), northstar("NST")).status()).isEqualTo(404);
        assertThat(bob.post(url(envA, "apply"), northstar("NST")).status()).isEqualTo(404);
        // A refused apply leaves the stored identity exactly as it was.
        assertThat(one(envA, "SELECT short_name || '|' || revision FROM organization_settings WHERE environment_id = ?")).isEqualTo("MRTA|0");
        assertThat(one(envA, "SELECT hostname FROM device WHERE environment_id = ? AND id = 'dev1'")).isEqualTo("MRTA-LT0148");
        assertThat(one(envA, "SELECT count(*)::text FROM environment_snapshot WHERE environment_id = ? AND kind = 'SAFETY'")).isEqualTo("0");
    }
}
