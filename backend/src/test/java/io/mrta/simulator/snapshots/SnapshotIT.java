package io.mrta.simulator.snapshots;

import static io.mrta.simulator.support.BaselineFixture.ADMIN;
import static io.mrta.simulator.support.BaselineFixture.ADMIN_PASSWORD;
import static io.mrta.simulator.support.BaselineFixture.ARTICLE_1;
import static org.assertj.core.api.Assertions.assertThat;

import io.mrta.simulator.support.ApiClient;
import io.mrta.simulator.support.BaselineFixture;
import io.mrta.simulator.support.PostgresIntegrationTest;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Map;
import java.util.UUID;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.transaction.support.TransactionTemplate;

class SnapshotIT extends PostgresIntegrationTest {

    @Value("${local.server.port}")
    int port;

    @Value("${mrta.snapshots.dir}")
    String snapshotDir;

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
        envA = alice.register("snap-a-" + suffix + "@example.test", "Alice", "correct horse battery");
        envB = bob.register("snap-b-" + suffix + "@example.test", "Bob", "another long password");
        assertThat(alice.simSignIn(envA, ADMIN, ADMIN_PASSWORD).status()).isEqualTo(200);
        assertThat(bob.simSignIn(envB, ADMIN, ADMIN_PASSWORD).status()).isEqualTo(200);
    }

    private static String kb(String env) {
        return "/api/v1/environments/" + env + "/articles";
    }

    private static String snaps(String env) {
        return "/api/v1/environments/" + env + "/snapshots";
    }

    private int articleCount(ApiClient c, String env) {
        return c.get(kb(env)).json().get("articles").size();
    }

    private String title(ApiClient c, String env, String id) {
        return c.get(kb(env) + "/" + id).text("/article/title");
    }

    @Test
    void restoreBringsBackExactStateAndCanBeUndone() {
        String original = title(alice, envA, ARTICLE_1);
        assertThat(original).isNotBlank();
        var s1 = alice.post(snaps(envA), Map.of("name", "Clean", "description", "before changes"));
        assertThat(s1.status()).isEqualTo(201);
        assertThat(s1.json().get("rowCount").asLong()).isPositive();
        String s1id = s1.text("/id");

        assertThat(alice.patch(kb(envA) + "/" + ARTICLE_1, Map.of("title", "Changed after snapshot")).status()).isEqualTo(200);
        assertThat(alice.delete(kb(envA) + "/cfixturearticle0000000002").status()).isEqualTo(200);
        assertThat(articleCount(alice, envA)).isEqualTo(2);
        // Bob changes his own environment too; restoring Alice's must not touch it.
        assertThat(bob.delete(kb(envB) + "/cfixturearticle0000000003").status()).isEqualTo(200);

        var restored = alice.post(snaps(envA) + "/" + s1id + "/restore", Map.of());
        assertThat(restored.status()).isEqualTo(200);
        // Restore ends simulated sessions (epoch fencing); the platform session stays.
        assertThat(alice.get(kb(envA)).status()).isEqualTo(401);
        assertThat(alice.simSignIn(envA, ADMIN, ADMIN_PASSWORD).status()).isEqualTo(200);
        assertThat(articleCount(alice, envA)).isEqualTo(3);
        assertThat(title(alice, envA, ARTICLE_1)).isEqualTo(original);
        assertThat(articleCount(bob, envB)).isEqualTo(2);

        // The state that was replaced became the safety snapshot; restoring it undoes the restore.
        var list = alice.get(snaps(envA)).json();
        var safety = java.util.stream.StreamSupport.stream(list.spliterator(), false)
                .filter(n -> "SAFETY".equals(n.get("kind").asString())).toList();
        assertThat(safety).hasSize(1);
        assertThat(alice.post(snaps(envA) + "/" + safety.get(0).get("id").asString() + "/restore", Map.of()).status()).isEqualTo(200);
        assertThat(alice.simSignIn(envA, ADMIN, ADMIN_PASSWORD).status()).isEqualTo(200);
        assertThat(articleCount(alice, envA)).isEqualTo(2);
        assertThat(title(alice, envA, ARTICLE_1)).isEqualTo("Changed after snapshot");
        // Still exactly one safety snapshot (it was replaced, not added).
        long safetyCount = java.util.stream.StreamSupport.stream(alice.get(snaps(envA)).json().spliterator(), false)
                .filter(n -> "SAFETY".equals(n.get("kind").asString())).count();
        assertThat(safetyCount).isEqualTo(1);
    }

    @Test
    void quotaRenameAndDelete() {
        String first = null;
        for (int i = 1; i <= 5; i++) {
            var r = alice.post(snaps(envA), Map.of("name", "S" + i));
            assertThat(r.status()).isEqualTo(201);
            if (first == null) {
                first = r.text("/id");
            }
        }
        var sixth = alice.post(snaps(envA), Map.of("name", "S6"));
        assertThat(sixth.status()).isEqualTo(409);
        assertThat(sixth.text("/code")).isEqualTo("snapshot_quota");

        var renamed = alice.patch(snaps(envA) + "/" + first, Map.of("name", "Renamed", "description", "now described"));
        assertThat(renamed.status()).isEqualTo(200);
        assertThat(renamed.text("/name")).isEqualTo("Renamed");
        assertThat(renamed.text("/description")).isEqualTo("now described");
        assertThat(alice.post(snaps(envA), Map.of("name", "  ")).status()).isEqualTo(400);

        assertThat(alice.delete(snaps(envA) + "/" + first).status()).isEqualTo(204);
        assertThat(alice.post(snaps(envA), Map.of("name", "S6")).status()).isEqualTo(201);
        assertThat(alice.get(snaps(envA)).json().size()).isEqualTo(5);
    }

    @Test
    void anotherTraineeCanNeitherSeeNorUseSnapshots() {
        String id = alice.post(snaps(envA), Map.of("name", "Private")).text("/id");
        assertThat(bob.get(snaps(envA)).status()).isEqualTo(404);
        assertThat(bob.post(snaps(envA), Map.of("name", "x")).status()).isEqualTo(404);
        assertThat(bob.post(snaps(envA) + "/" + id + "/restore", Map.of()).status()).isEqualTo(404);
        // Alice's snapshot id under Bob's own environment: not found, never cross-restored.
        assertThat(bob.post(snaps(envB) + "/" + id + "/restore", Map.of()).status()).isEqualTo(404);
        assertThat(bob.delete(snaps(envB) + "/" + id).status()).isEqualTo(404);
        assertThat(bob.post("/api/v1/environments/" + envA + "/reset", Map.of()).status()).isEqualTo(404);
        assertThat(alice.get(snaps(envA)).json().size()).isEqualTo(1);
    }

    @Test
    void resetReturnsToBaselineKeepingTheOldStateAsSafety() {
        assertThat(alice.delete(kb(envA) + "/cfixturearticle0000000002").status()).isEqualTo(200);
        assertThat(alice.post(kb(envA), Map.of("title", "Mine", "category", "General", "symptoms", "s", "procedure", "p")).status()).isEqualTo(201);
        assertThat(alice.post("/api/v1/environments/" + envA + "/reset", Map.of()).status()).isEqualTo(204);
        assertThat(alice.simSignIn(envA, ADMIN, ADMIN_PASSWORD).status()).isEqualTo(200);
        assertThat(articleCount(alice, envA)).isEqualTo(3);
        var list = alice.get(snaps(envA)).json();
        assertThat(list.size()).isEqualTo(1);
        assertThat(list.get(0).get("kind").asString()).isEqualTo("SAFETY");
        // New rows after a reset still get fresh, non-colliding ids/numbers.
        var created = alice.post(kb(envA), Map.of("title", "After reset", "category", "General", "symptoms", "s", "procedure", "p"));
        assertThat(created.status()).isEqualTo(201);
    }

    @Test
    void damagedSnapshotIsRefusedAndNothingChanges() throws Exception {
        String id = alice.post(snaps(envA), Map.of("name", "Will be damaged")).text("/id");
        Path file = Path.of(snapshotDir, envA, id + ".jsonl.gz");
        assertThat(file).exists();
        byte[] bytes = Files.readAllBytes(file);
        bytes[bytes.length / 2] ^= 0x55;
        Files.write(file, bytes);
        assertThat(alice.delete(kb(envA) + "/cfixturearticle0000000002").status()).isEqualTo(200);
        var r = alice.post(snaps(envA) + "/" + id + "/restore", Map.of());
        assertThat(r.status()).isEqualTo(409);
        assertThat(r.text("/code")).isEqualTo("snapshot_corrupt");
        assertThat(articleCount(alice, envA)).isEqualTo(2);
    }

    private long rows(String env, String table) {
        try (var scope = io.mrta.simulator.common.tenancy.EnvironmentContext.enter(UUID.fromString(env))) {
            return tx.execute(s -> jdbc.sql("SELECT count(*) FROM " + table).query(Long.class).single());
        }
    }

    @Test
    void deletingAnEnvironmentRemovesItsDataAndSnapshotsOnly() throws Exception {
        String name = alice.get("/api/v1/environments/" + envA).text("/name");
        var snap = alice.post(snaps(envA), Map.of("name", "Keep me?", "description", "goes with the environment"));
        assertThat(snap.status()).isEqualTo(201);
        Path file = Path.of(snapshotDir, envA, snap.text("/id") + ".jsonl.gz");
        assertThat(Files.exists(file)).isTrue();
        long bobArticles = rows(envB, "knowledge_article");
        assertThat(rows(envA, "sim_operator")).isPositive();

        // Someone else's environment looks like it doesn't exist; a wrong or missing name is refused.
        assertThat(bob.delete("/api/v1/environments/" + envA, Map.of("confirmName", name)).status()).isEqualTo(404);
        assertThat(alice.delete("/api/v1/environments/" + envA, Map.of("confirmName", name + " ")).status()).isEqualTo(400);
        assertThat(alice.delete("/api/v1/environments/" + envA).status()).isEqualTo(400);
        assertThat(alice.get(kb(envA)).status()).isEqualTo(200);

        assertThat(alice.delete("/api/v1/environments/" + envA, Map.of("confirmName", name)).status()).isEqualTo(204);
        assertThat(alice.get("/api/v1/environments/" + envA).status()).isEqualTo(404);
        assertThat(alice.get(kb(envA)).status()).isEqualTo(404);
        assertThat(rows(envA, "sim_operator")).isZero();
        assertThat(rows(envA, "knowledge_article")).isZero();
        assertThat(jdbc.sql("SELECT count(*) FROM environment_snapshot WHERE environment_id = ?").param(UUID.fromString(envA)).query(Long.class).single()).isZero();
        assertThat(Files.exists(file)).isFalse();
        assertThat(jdbc.sql("SELECT count(*) FROM platform_audit_event WHERE action = 'ENVIRONMENT_DELETED' AND target_id = ?").param(envA).query(Long.class).single())
                .isEqualTo(1);
        // The other trainee is untouched.
        assertThat(rows(envB, "knowledge_article")).isEqualTo(bobArticles);
        assertThat(bob.get(kb(envB)).status()).isEqualTo(200);
    }

    @Test
    void aTemplateEnvironmentCanNotBeDeleted() {
        // Templates have no owner (a check constraint), so to every trainee one simply doesn't exist; the service's own
        // template check is a second line behind that.
        UUID templateEnv = jdbc.sql("SELECT environment_id FROM environment_template WHERE code = 'baseline' ORDER BY version DESC LIMIT 1").query(UUID.class).single();
        String name = jdbc.sql("SELECT name FROM training_environment WHERE id = ?").param(templateEnv).query(String.class).single();
        assertThat(alice.delete("/api/v1/environments/" + templateEnv, Map.of("confirmName", name)).status()).isEqualTo(404);
        assertThat(jdbc.sql("SELECT status FROM training_environment WHERE id = ?").param(templateEnv).query(String.class).single()).isEqualTo("READY");
    }
}
