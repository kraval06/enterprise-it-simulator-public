package io.mrta.simulator.knowledge;

import static io.mrta.simulator.support.BaselineFixture.ADMIN;
import static io.mrta.simulator.support.BaselineFixture.ADMIN_PASSWORD;
import static io.mrta.simulator.support.BaselineFixture.ARTICLE_1;
import static io.mrta.simulator.support.BaselineFixture.TECH;
import static io.mrta.simulator.support.BaselineFixture.TECH_PASSWORD;
import static org.assertj.core.api.Assertions.assertThat;

import io.mrta.simulator.common.tenancy.EnvironmentContext;
import io.mrta.simulator.support.ApiClient;
import io.mrta.simulator.support.BaselineFixture;
import io.mrta.simulator.support.PostgresIntegrationTest;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.transaction.support.TransactionTemplate;

/**
 * The Phase 2 vertical slice end to end over HTTP: platform sign-up → private environment
 * → simulated sign-in → Knowledge Base, with two trainees who must never see or touch
 * each other's data, even with guessed or swapped ids.
 */
class KnowledgeTenantIsolationIT extends PostgresIntegrationTest {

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
    void twoTrainees() {
        BaselineFixture.ensureInstalled(jdbc, tx);
        String suffix = UUID.randomUUID().toString().substring(0, 8);
        alice = new ApiClient(port);
        bob = new ApiClient(port);
        envA = alice.register("alice-" + suffix + "@example.test", "Alice", "correct horse battery");
        envB = bob.register("bob-" + suffix + "@example.test", "Bob", "another long password");
        assertThat(alice.simSignIn(envA, ADMIN, ADMIN_PASSWORD).status()).isEqualTo(200);
        assertThat(bob.simSignIn(envB, ADMIN, ADMIN_PASSWORD).status()).isEqualTo(200);
    }

    private String kb(String env) {
        return "/api/v1/environments/" + env + "/articles";
    }

    private Map<String, Object> newArticle(String title) {
        return Map.of("title", title, "category", "Testing", "symptoms", "Something broke", "procedure", "1. Fix it");
    }

    @Test
    void eachTraineeGetsAReadyEnvironmentClonedFromTheBaseline() {
        assertThat(envA).isNotEqualTo(envB);
        var list = alice.get(kb(envA));
        assertThat(list.status()).isEqualTo(200);
        assertThat(list.json().get("articles")).hasSize(3);
        assertThat(alice.get("/api/v1/environments").json()).hasSize(1);
    }

    @Test
    void anArticleCreatedInAIsInvisibleToB() {
        var created = alice.post(kb(envA), newArticle("Only in A"));
        assertThat(created.status()).isEqualTo(201);
        assertThat(created.text("/article/articleId")).isEqualTo("KB0004");
        String id = created.text("/article/id");

        assertThat(titles(alice.get(kb(envA) + "?q=only+in")) ).containsExactly("Only in A");
        assertThat(titles(bob.get(kb(envB) + "?q=only+in"))).isEmpty();
        // B guesses A's article id inside B's own environment: not found.
        assertThat(bob.get(kb(envB) + "/" + id).status()).isEqualTo(404);
        assertThat(bob.patch(kb(envB) + "/" + id, Map.of("title", "pwned")).status()).isEqualTo(404);
        assertThat(bob.delete(kb(envB) + "/" + id).status()).isEqualTo(404);
        assertThat(alice.get(kb(envA) + "/" + id).text("/article/title")).isEqualTo("Only in A");
    }

    @Test
    void usingAnotherTraineesEnvironmentIdIsNotFoundNotForbidden() {
        assertThat(bob.get(kb(envA)).status()).isEqualTo(404);
        assertThat(bob.post(kb(envA), newArticle("intrusion")).status()).isEqualTo(404);
        assertThat(bob.get("/api/v1/environments/" + envA).status()).isEqualTo(404);
        assertThat(bob.get("/api/v1/environments/" + UUID.randomUUID() + "/articles").status()).isEqualTo(404);
        assertThat(bob.get("/api/v1/environments/not-a-uuid/articles").status()).isEqualTo(404);
        assertThat(alice.get(kb(envA)).json().get("articles")).hasSize(3);
    }

    @Test
    void sameTemplateIdsAreIndependentCopies() {
        // Both environments contain ARTICLE_1 (cloned ids). Changing B's copy leaves A's intact.
        assertThat(bob.patch(kb(envB) + "/" + ARTICLE_1, Map.of("title", "Bob's version")).status()).isEqualTo(200);
        assertThat(bob.delete(kb(envB) + "/" + "cfixturearticle0000000002").status()).isEqualTo(200);
        assertThat(alice.get(kb(envA) + "/" + ARTICLE_1).text("/article/title")).isEqualTo("Unlocking an AD account");
        assertThat(alice.get(kb(envA)).json().get("articles")).hasSize(3);
        assertThat(bob.get(kb(envB)).json().get("articles")).hasSize(2);
    }

    @Test
    void rowLevelSecurityHidesOtherEnvironmentsEvenFromAnUnscopedQuery() {
        alice.post(kb(envA), newArticle("rls probe"));
        try (var scope = EnvironmentContext.enter(UUID.fromString(envB))) {
            Long visible = tx.execute(s -> jdbc.sql("SELECT count(*) FROM knowledge_article WHERE title = 'rls probe'").query(Long.class).single());
            assertThat(visible).isZero();
            // Writing a row into A while scoped to B is refused by the policy's WITH CHECK.
            Throwable err = org.assertj.core.api.Assertions.catchThrowable(() -> tx.executeWithoutResult(s -> jdbc.sql("""
                    INSERT INTO knowledge_article (environment_id, id, article_id, title, category, symptoms, procedure)
                    VALUES (?, 'cx', 'KB9999', 't', 'c', 's', 'p')""").param(UUID.fromString(envA)).update()));
            assertThat(err).rootCause().hasMessageContaining("row-level security");
        }
        // No environment in scope at all: nothing visible (fail closed).
        Long none = tx.execute(s -> jdbc.sql("SELECT count(*) FROM knowledge_article").query(Long.class).single());
        assertThat(none).isZero();
    }

    @Test
    void simulatedSignInIsRequiredAndSeparateFromThePlatformSession() {
        ApiClient carol = new ApiClient(port);
        String envC = carol.register("carol-" + UUID.randomUUID().toString().substring(0, 8) + "@example.test", "Carol", "yet another password");
        var res = carol.get(kb(envC));
        assertThat(res.status()).isEqualTo(401);
        assertThat(res.text("/code")).isEqualTo("sim_unauthenticated");
        assertThat(carol.simSignIn(envC, ADMIN, "wrong password").status()).isEqualTo(401);
        assertThat(carol.simSignIn(envC, "system.monitor", "anything").status()).isEqualTo(401);
        // Signing out of the simulation keeps the platform session.
        carol.simSignIn(envC, ADMIN, ADMIN_PASSWORD);
        assertThat(carol.delete("/api/v1/environments/" + envC + "/sim-session").status()).isEqualTo(204);
        assertThat(carol.get("/api/v1/auth/me").status()).isEqualTo(200);
        assertThat(carol.get(kb(envC)).status()).isEqualTo(401);
    }

    @Test
    void technicianCannotEditAndTheDenialIsAuditedInItsOwnEnvironment() {
        ApiClient techClient = new ApiClient(port);
        String env = techClient.register("tech-" + UUID.randomUUID().toString().substring(0, 8) + "@example.test", "Tess", "tech user password");
        techClient.simSignIn(env, TECH, TECH_PASSWORD);
        assertThat(techClient.get(kb(env)).status()).isEqualTo(200);
        var denied = techClient.post(kb(env), newArticle("nope"));
        assertThat(denied.status()).isEqualTo(403);
        try (var scope = EnvironmentContext.enter(UUID.fromString(env))) {
            Long denials = tx.execute(s -> jdbc.sql("SELECT count(*) FROM audit_event WHERE action = 'PERMISSION_DENIED' AND NOT success").query(Long.class).single());
            assertThat(denials).isEqualTo(1);
        }
        try (var scope = EnvironmentContext.enter(UUID.fromString(envA))) {
            Long inA = tx.execute(s -> jdbc.sql("SELECT count(*) FROM audit_event WHERE action = 'PERMISSION_DENIED'").query(Long.class).single());
            assertThat(inA).isZero();
        }
    }

    @Test
    void patchChangesOnlyWhatIsSentClearsExplicitNullsAndIgnoresUnknownFields() {
        String id = alice.post(kb(envA), Map.of("title", "Patch me", "category", "C", "symptoms", "S", "procedure", "P",
                "commands", "Get-Thing", "alternatives", "Other way")).text("/article/id");
        Map<String, Object> body = new HashMap<>();
        body.put("procedure", "P2");
        body.put("commands", null);           // explicit null clears an optional field
        body.put("isBookmarked", true);        // what the legacy UI sends: ignored
        body.put("ticketLinks", List.of());
        var res = alice.patch(kb(envA) + "/" + id, body);
        assertThat(res.status()).isEqualTo(200);
        var a = alice.get(kb(envA) + "/" + id).json().get("article");
        assertThat(a.get("procedure").asString()).isEqualTo("P2");
        assertThat(a.get("commands").isNull()).isTrue();
        assertThat(a.get("alternatives").asString()).isEqualTo("Other way"); // absent: unchanged
        assertThat(a.get("title").asString()).isEqualTo("Patch me");
        assertThat(alice.patch(kb(envA) + "/" + id, Map.of("title", " ")).status()).isEqualTo(400);
    }

    @Test
    void bookmarksArePerOperatorAndFilterTheList() {
        assertThat(alice.post(kb(envA) + "/" + ARTICLE_1 + "/bookmark", null).json().get("bookmarked").asBoolean()).isTrue();
        assertThat(titles(alice.get(kb(envA) + "?bookmarked=true"))).containsExactly("Unlocking an AD account");
        assertThat(titles(bob.get(kb(envB) + "?bookmarked=true"))).isEmpty();
        assertThat(alice.post(kb(envA) + "/" + ARTICLE_1 + "/bookmark", null).json().get("bookmarked").asBoolean()).isFalse();
    }

    @Test
    void concurrentCreatesGetDistinctKbNumbers() throws Exception {
        List<Thread> threads = new ArrayList<>();
        List<String> numbers = java.util.Collections.synchronizedList(new ArrayList<>());
        for (int i = 0; i < 8; i++) {
            int n = i;
            threads.add(Thread.ofVirtual().start(() -> numbers.add(alice.post(kb(envA), newArticle("c" + n)).text("/article/articleId"))));
        }
        for (Thread t : threads) {
            t.join();
        }
        assertThat(numbers).doesNotHaveDuplicates().hasSize(8).allMatch(s -> s.matches("KB\\d{4}"));
    }

    private static List<String> titles(ApiClient.Response r) {
        List<String> out = new ArrayList<>();
        r.json().get("articles").forEach(a -> out.add(a.get("title").asString()));
        return out;
    }
}
