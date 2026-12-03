package io.mrta.simulator.snapshots;

import static io.mrta.simulator.support.BaselineFixture.ADMIN;
import static io.mrta.simulator.support.BaselineFixture.ADMIN_PASSWORD;
import static io.mrta.simulator.support.BaselineFixture.ARTICLE_1;
import static org.assertj.core.api.Assertions.assertThat;

import io.mrta.simulator.common.tenancy.EnvironmentContext;
import io.mrta.simulator.support.ApiClient;
import io.mrta.simulator.support.BaselineFixture;
import io.mrta.simulator.support.PostgresIntegrationTest;
import java.net.URI;
import java.security.SecureRandom;
import java.util.HexFormat;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.transaction.support.TransactionTemplate;
import org.testcontainers.containers.GenericContainer;
import org.testcontainers.containers.wait.strategy.Wait;
import org.testcontainers.images.builder.Transferable;
import software.amazon.awssdk.auth.credentials.AwsBasicCredentials;
import software.amazon.awssdk.auth.credentials.StaticCredentialsProvider;
import software.amazon.awssdk.core.sync.RequestBody;
import software.amazon.awssdk.http.urlconnection.UrlConnectionHttpClient;
import software.amazon.awssdk.regions.Region;
import software.amazon.awssdk.services.s3.S3Client;
import software.amazon.awssdk.services.s3.S3Configuration;

/**
 * Snapshots in an S3-compatible bucket (SeaweedFS's S3 gateway, with SigV4 credentials, standing in for OCI Object
 * Storage; MinIO no longer publishes images): create, restore, delete, damaged objects refused, the per-environment byte
 * quota, and safety-snapshot retention.
 */
class S3SnapshotStoreIT extends PostgresIntegrationTest {

    static final String ACCESS = "mrta-test-access";
    static final String SECRET = "mrta-test-secret-0123456789";
    static final String S3_CONFIG = """
            {"identities": [{"name": "mrta", "credentials": [{"accessKey": "%s", "secretKey": "%s"}], "actions": ["Admin", "Read", "List", "Tagging", "Write"]}]}
            """.formatted(ACCESS, SECRET);
    static final GenericContainer<?> S3 = new GenericContainer<>("chrislusf/seaweedfs:4.56")
            .withCopyToContainer(Transferable.of(S3_CONFIG), "/etc/seaweedfs/s3.json")
            .withCommand("server", "-dir=/data", "-s3", "-s3.port=8333", "-s3.config=/etc/seaweedfs/s3.json")
            .withExposedPorts(8333)
            .waitingFor(Wait.forListeningPort());
    static final String BUCKET = "mrta-snapshots";
    static final long MAX_BYTES = 200_000;

    static {
        S3.start();
    }

    static String url() {
        return "http://" + S3.getHost() + ":" + S3.getMappedPort(8333);
    }

    static S3Client client() {
        return S3Client.builder().endpointOverride(URI.create(url())).region(Region.US_EAST_1)
                .credentialsProvider(StaticCredentialsProvider.create(AwsBasicCredentials.create(ACCESS, SECRET)))
                .httpClientBuilder(UrlConnectionHttpClient.builder())
                .serviceConfiguration(S3Configuration.builder().pathStyleAccessEnabled(true).build()).build();
    }

    @DynamicPropertySource
    static void s3(DynamicPropertyRegistry registry) {
        // The gateway answers before its storage is ready: retry creating the bucket for a while.
        for (int i = 0; ; i++) {
            try (S3Client s3 = client()) {
                if (s3.listBuckets().buckets().stream().noneMatch(b -> b.name().equals(BUCKET))) s3.createBucket(r -> r.bucket(BUCKET));
                break;
            } catch (RuntimeException e) {
                if (i > 30) throw e;
                try {
                    Thread.sleep(1000);
                } catch (InterruptedException ie) {
                    throw new IllegalStateException(ie);
                }
            }
        }
        registry.add("mrta.snapshots.store", () -> "s3");
        registry.add("mrta.snapshots.s3.endpoint", S3SnapshotStoreIT::url);
        registry.add("mrta.snapshots.s3.bucket", () -> BUCKET);
        registry.add("mrta.snapshots.s3.access-key", () -> ACCESS);
        registry.add("mrta.snapshots.s3.secret-key", () -> SECRET);
        registry.add("mrta.snapshots.s3.prefix", () -> "test/");
        registry.add("mrta.snapshots.max-bytes-per-environment", () -> String.valueOf(MAX_BYTES));
    }

    @Value("${local.server.port}")
    int port;

    @Autowired
    JdbcClient jdbc;

    @Autowired
    TransactionTemplate tx;

    @Autowired
    SnapshotService snapshots;

    @Autowired
    SnapshotStore store;

    ApiClient alice;
    String env;

    @BeforeEach
    void setUp() {
        BaselineFixture.ensureInstalled(jdbc, tx);
        alice = new ApiClient(port);
        env = alice.register("s3-" + UUID.randomUUID().toString().substring(0, 8) + "@example.test", "Alice", "correct horse battery");
        assertThat(alice.simSignIn(env, ADMIN, ADMIN_PASSWORD).status()).isEqualTo(200);
    }

    private String snaps() {
        return "/api/v1/environments/" + env + "/snapshots";
    }

    private List<String> objects() {
        try (S3Client s3 = client()) {
            return s3.listObjectsV2(r -> r.bucket(BUCKET).prefix("test/" + env + "/")).contents().stream().map(o -> o.key()).toList();
        }
    }

    private String key(String snapshotId) {
        return jdbc.sql("SELECT storage_key FROM environment_snapshot WHERE id = ?").param(UUID.fromString(snapshotId)).query(String.class).single();
    }

    @Test
    void snapshotsLiveInTheBucketAndRestoreFromIt() {
        assertThat(store).isInstanceOf(S3SnapshotStore.class);
        // The server checks signatures: a wrong secret is refused (so the store's SigV4 signing is really exercised).
        try (S3Client wrong = S3Client.builder().endpointOverride(URI.create(url())).region(Region.US_EAST_1)
                .credentialsProvider(StaticCredentialsProvider.create(AwsBasicCredentials.create(ACCESS, "wrong-secret")))
                .httpClientBuilder(UrlConnectionHttpClient.builder())
                .serviceConfiguration(S3Configuration.builder().pathStyleAccessEnabled(true).build()).build()) {
            org.assertj.core.api.Assertions.assertThatThrownBy(() -> wrong.listObjectsV2(r -> r.bucket(BUCKET)))
                    .isInstanceOf(software.amazon.awssdk.services.s3.model.S3Exception.class);
        }
        var s1 = alice.post(snaps(), Map.of("name", "In the bucket"));
        assertThat(s1.status()).isEqualTo(201);
        String id = s1.text("/id");
        assertThat(objects()).containsExactly("test/" + key(id));

        String kb = "/api/v1/environments/" + env + "/articles/" + ARTICLE_1;
        String original = alice.get(kb).text("/article/title");
        assertThat(alice.patch(kb, Map.of("title", "Changed")).status()).isEqualTo(200);
        assertThat(alice.post(snaps() + "/" + id + "/restore", Map.of()).status()).isEqualTo(200);
        assertThat(alice.simSignIn(env, ADMIN, ADMIN_PASSWORD).status()).isEqualTo(200);
        assertThat(alice.get(kb).text("/article/title")).isEqualTo(original);
        assertThat(objects()).hasSize(2); // the manual snapshot and the safety snapshot taken before restoring

        var usage = alice.get(snaps() + "/usage").json();
        assertThat(usage.get("manualCount").asLong()).isEqualTo(1);
        assertThat(usage.get("bytesUsed").asLong()).isPositive();
        assertThat(usage.get("bytesQuota").asLong()).isEqualTo(MAX_BYTES);

        // A damaged object is refused (SHA-256 mismatch), and the environment is left as it is.
        try (S3Client s3 = client()) {
            s3.putObject(r -> r.bucket(BUCKET).key("test/" + key(id)), RequestBody.fromBytes("not a snapshot".getBytes()));
        }
        var damaged = alice.post(snaps() + "/" + id + "/restore", Map.of());
        assertThat(damaged.status()).isEqualTo(409);
        assertThat(damaged.text("/code")).isEqualTo("snapshot_corrupt");

        assertThat(alice.delete(snaps() + "/" + id).status()).isEqualTo(204);
        assertThat(objects()).hasSize(1); // only the safety snapshot is left
    }

    @Test
    void theByteQuotaRefusesASnapshotThatDoesntFitAndLeavesNoObjectBehind() {
        assertThat(alice.post(snaps(), Map.of("name", "Small")).status()).isEqualTo(201);
        // Make the organization's data large and incompressible.
        byte[] noise = new byte[MAX_BYTES > 0 ? (int) MAX_BYTES : 0];
        new SecureRandom().nextBytes(noise);
        UUID e = UUID.fromString(env);
        try (var scope = EnvironmentContext.enter(e)) {
            tx.executeWithoutResult(s -> jdbc.sql("UPDATE knowledge_article SET procedure = ? WHERE environment_id = ? AND id = ?")
                    .params(HexFormat.of().formatHex(noise), e, ARTICLE_1).update());
        }
        var big = alice.post(snaps(), Map.of("name", "Too big"));
        assertThat(big.status()).isEqualTo(409);
        assertThat(big.text("/code")).isEqualTo("snapshot_storage_quota");
        assertThat(objects()).hasSize(1);
        // Safety snapshots are never refused: a reset still keeps the trainee's state first.
        assertThat(alice.post("/api/v1/environments/" + env + "/reset", Map.of()).status()).isEqualTo(204);
        assertThat(alice.get(snaps()).body()).contains("SAFETY");
    }

    @Test
    void oldSafetySnapshotsAreRemovedManualOnesKept() {
        assertThat(alice.post(snaps(), Map.of("name", "Keep me")).status()).isEqualTo(201);
        assertThat(alice.post("/api/v1/environments/" + env + "/reset", Map.of()).status()).isEqualTo(204);
        assertThat(objects()).hasSize(2);
        jdbc.sql("UPDATE environment_snapshot SET created_at = now() - interval '40 days' WHERE environment_id = ?").param(UUID.fromString(env)).update();
        assertThat(snapshots.pruneSafetySnapshots()).isGreaterThanOrEqualTo(1);
        assertThat(alice.get(snaps()).body()).contains("Keep me").doesNotContain("SAFETY");
        assertThat(objects()).hasSize(1);
    }
}
