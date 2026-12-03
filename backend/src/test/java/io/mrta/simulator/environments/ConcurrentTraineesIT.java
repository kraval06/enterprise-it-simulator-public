package io.mrta.simulator.environments;

import static io.mrta.simulator.support.BaselineFixture.ADMIN;
import static io.mrta.simulator.support.BaselineFixture.ADMIN_PASSWORD;
import static io.mrta.simulator.support.BaselineFixture.ARTICLE_1;
import static org.assertj.core.api.Assertions.assertThat;

import io.mrta.simulator.support.ApiClient;
import io.mrta.simulator.support.BaselineFixture;
import io.mrta.simulator.support.PostgresIntegrationTest;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.transaction.support.TransactionTemplate;

/**
 * Many trainees at once: registration (each provisioned from the baseline), simulated sign-in, writes to the same row id
 * in their own environment, snapshots and restores all running concurrently. Every request succeeds and nobody sees
 * another trainee's data (pooled connections must never carry one environment's setting into another's request).
 */
class ConcurrentTraineesIT extends PostgresIntegrationTest {

    static final int TRAINEES = 12;
    static final int ROUNDS = 15;

    @Value("${local.server.port}")
    int port;

    @Autowired
    JdbcClient jdbc;

    @Autowired
    TransactionTemplate tx;

    record Trainee(ApiClient client, String env, String tag) {
        String path(String p) {
            return "/api/v1/environments/" + env + p;
        }
    }

    @Test
    void concurrentTraineesStayIsolatedAndEveryRequestSucceeds() throws Exception {
        BaselineFixture.ensureInstalled(jdbc, tx);
        ExecutorService pool = Executors.newFixedThreadPool(TRAINEES);
        CyclicBarrier start = new CyclicBarrier(TRAINEES);
        try {
            List<CompletableFuture<List<String>>> runs = new ArrayList<>();
            for (int i = 0; i < TRAINEES; i++) {
                String tag = "T" + i + "-" + UUID.randomUUID().toString().substring(0, 6);
                runs.add(CompletableFuture.supplyAsync(() -> work(tag, start), pool));
            }
            List<String> problems = new ArrayList<>();
            for (var r : runs) problems.addAll(r.get(5, TimeUnit.MINUTES));
            assertThat(problems).isEmpty();
        } finally {
            pool.shutdownNow();
        }
    }

    /** One trainee's session; returns what went wrong (empty when everything held). */
    private List<String> work(String tag, CyclicBarrier start) {
        List<String> problems = new ArrayList<>();
        try {
            ApiClient c = new ApiClient(port);
            start.await(1, TimeUnit.MINUTES); // everyone registers (and is provisioned) at the same moment
            Trainee t = new Trainee(c, c.register("conc-" + tag.toLowerCase() + "@example.test", tag, "correct horse battery"), tag);
            expect(problems, tag + " sim sign-in", c.simSignIn(t.env(), ADMIN, ADMIN_PASSWORD).status(), 200);
            String article = t.path("/articles/" + ARTICLE_1);
            String snapshotId = null;
            for (int round = 0; round < ROUNDS; round++) {
                String title = tag + " round " + round;
                expect(problems, tag + " write " + round, c.patch(article, Map.of("title", title)).status(), 200);
                var read = c.get(article);
                expect(problems, tag + " read " + round, read.status(), 200);
                if (!title.equals(read.text("/article/title"))) problems.add(tag + " read " + round + " saw \"" + read.text("/article/title") + "\"");
                var list = c.get(t.path("/articles")).body();
                if (list.contains(" round ") && !list.matches("(?s).*\\b" + tag + " round .*")) problems.add(tag + " list shows another trainee's title");
                for (String other : List.of("T0-", "T1-", "T2-", "T3-")) {
                    if (!tag.startsWith(other) && list.contains(other) && !list.contains(tag)) problems.add(tag + " list contains " + other);
                }
                if (round == 5) {
                    var s = c.post(t.path("/snapshots"), Map.of("name", tag + " at round 5"));
                    expect(problems, tag + " snapshot", s.status(), 201);
                    snapshotId = s.text("/id");
                }
            }
            if (snapshotId != null) {
                expect(problems, tag + " restore", c.post(t.path("/snapshots/" + snapshotId + "/restore"), Map.of()).status(), 200);
                expect(problems, tag + " sign-in after restore", c.simSignIn(t.env(), ADMIN, ADMIN_PASSWORD).status(), 200);
                String restored = c.get(article).text("/article/title");
                if (!(tag + " round 5").equals(restored)) problems.add(tag + " restored to \"" + restored + "\"");
            }
            // Nobody can open anyone else's environment: try the others' ids through this trainee's session.
            for (String row : jdbc.sql("SELECT id::text FROM training_environment WHERE kind = 'TRAINEE' AND id::text <> ? ORDER BY created_at DESC LIMIT 5")
                    .param(t.env()).query(String.class).list()) {
                int status = c.get("/api/v1/environments/" + row + "/articles/" + ARTICLE_1).status();
                if (status != 404) problems.add(tag + " opened another environment: " + status);
            }
            expect(problems, tag + " delete", c.delete(t.path(""), Map.of("confirmName", c.get(t.path("")).text("/name"))).status(), 204);
        } catch (Exception e) {
            problems.add(tag + " " + e);
        }
        return problems;
    }

    private static void expect(List<String> problems, String what, int got, int want) {
        if (got != want) problems.add(what + ": HTTP " + got);
    }
}
