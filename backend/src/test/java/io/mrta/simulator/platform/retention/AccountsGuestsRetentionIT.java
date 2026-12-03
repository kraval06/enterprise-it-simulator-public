package io.mrta.simulator.platform.retention;

import static org.assertj.core.api.Assertions.assertThat;

import io.mrta.simulator.platform.guest.GuestChallenges;
import io.mrta.simulator.snapshots.SnapshotStore;
import io.mrta.simulator.support.ApiClient;
import io.mrta.simulator.support.BaselineFixture;
import io.mrta.simulator.support.PostgresIntegrationTest;
import io.mrta.simulator.support.TestClock;
import java.sql.Timestamp;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.test.context.TestConfiguration;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Primary;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.test.context.TestPropertySource;
import org.springframework.transaction.support.TransactionTemplate;

/**
 * Registration, persistent sessions, guest demos and the inactivity policy, against a real Postgres, with a clock the
 * test moves (days pass in microseconds). Each test makes its own accounts; nothing depends on test order.
 */
@TestPropertySource(properties = "mrta.mail.dev-outbox=true")
class AccountsGuestsRetentionIT extends PostgresIntegrationTest {

    @TestConfiguration
    static class Clocks {
        @Bean
        @Primary
        TestClock testClock() {
            return new TestClock();
        }
    }

    static final String PASSWORD = "a long enough password";

    @Value("${local.server.port}")
    int port;

    @Autowired
    JdbcClient jdbc;

    @Autowired
    TransactionTemplate tx;

    @Autowired
    TestClock clock;

    @Autowired
    Clock injected;

    @Autowired
    AccountCleanupService cleanup;

    @Autowired
    RetentionReviewTool review;

    @Autowired
    SnapshotStore store;

    String suffix;

    @BeforeEach
    void setUp() {
        BaselineFixture.ensureInstalled(jdbc, tx);
        suffix = UUID.randomUUID().toString().substring(0, 8);
    }

    // ── helpers ─────────────────────────────────────────────────────────────────────

    record Trainee(ApiClient client, String email, UUID id, String environment) {
    }

    private Trainee register(String name) {
        String email = name + "-" + suffix + "@example.test";
        ApiClient c = new ApiClient(port);
        String env = c.register(email, name, PASSWORD);
        return new Trainee(c, email, accountId(email), env);
    }

    private UUID accountId(String email) {
        return jdbc.sql("SELECT id FROM platform_account WHERE email = ?").param(email).query(UUID.class).single();
    }

    private Instant lastActivity(UUID id) {
        Timestamp t = jdbc.sql("SELECT last_activity_at FROM platform_account WHERE id = ?").param(id).query(Timestamp.class).single();
        return t == null ? null : t.toInstant();
    }

    private void setLastActivity(UUID id, Instant when) {
        jdbc.sql("UPDATE platform_account SET last_activity_at = ?, retention_applies_from = least(retention_applies_from, ?) WHERE id = ?")
                .params(Timestamp.from(when), Timestamp.from(when), id).update();
    }

    private boolean live(UUID id) {
        return jdbc.sql("SELECT count(*) FROM platform_account WHERE id = ? AND deleted_at IS NULL").param(id).query(Long.class).single() == 1;
    }

    private long environmentsOf(UUID id) {
        return jdbc.sql("SELECT count(*) FROM training_environment WHERE owner_account_id = ?").param(id).query(Long.class).single();
    }

    /** Rows in a few environment-scoped tables for this environment (the superuser view is not needed: counts only). */
    private long scopedRows(String env) {
        UUID e = UUID.fromString(env);
        long n = 0;
        for (String t : List.of("employee", "device", "ticket", "audit_event", "knowledge_article")) {
            n += tx.execute(s -> {
                jdbc.sql("SELECT set_config('app.environment_id', ?, true)").param(e.toString()).query(String.class).single();
                return jdbc.sql("SELECT count(*) FROM \"" + t + "\" WHERE environment_id = ?").param(e).query(Long.class).single();
            });
        }
        return n;
    }

    /** Runs the cleanup until a run deletes nothing (it works in batches; other test classes share the database). */
    private void drain() {
        for (int i = 0; i < 100; i++) {
            var r = cleanup.run(false);
            if (r.ran() && r.inactiveDeleted() + r.guestsDeleted() + r.incomplete() == 0) return;
        }
        throw new AssertionError("cleanup didn't settle");
    }

    private ApiClient guest() {
        ApiClient c = new ApiClient(port);
        var ch = c.post("/api/v1/guest/challenge", null);
        assertThat(ch.status()).isEqualTo(200);
        String challenge = ch.text("/challenge");
        String solution = GuestChallenges.solve(challenge, ch.json().get("difficulty").asInt());
        var started = c.post("/api/v1/guest/start", Map.of("challenge", challenge, "solution", solution));
        assertThat(started.status()).as(started.body()).isEqualTo(200);
        return c;
    }

    // ── qualifying activity ─────────────────────────────────────────────────────────

    @Test
    void theClockIsTheTestClock() {
        assertThat(injected).isSameAs(clock);
    }

    @Test
    void registrationStartsThePolicyAndOnlyRealActionsCountAsActivity() {
        Trainee t = register("act");
        var me = t.client().get("/api/v1/auth/me").json();
        assertThat(me.get("guest").asBoolean()).isFalse();
        assertThat(me.at("/retention/applies").asBoolean()).isTrue();
        assertThat(me.at("/retention/inactivityDays").asLong()).isEqualTo(7);
        Instant registered = lastActivity(t.id());
        assertThat(registered).isNotNull();

        clock.advance(Duration.ofMinutes(5));
        // Polling, reading, event lists: not activity.
        for (int i = 0; i < 3; i++) {
            t.client().get("/api/v1/auth/me");
            t.client().get("/api/v1/environments");
            t.client().get("/api/v1/environments/" + t.environment() + "/tickets");
        }
        assertThat(lastActivity(t.id())).isEqualTo(registered);
        // A refused change: not activity.
        assertThat(t.client().patch("/api/v1/account", Map.of("displayName", "")).status()).isEqualTo(400);
        assertThat(lastActivity(t.id())).isEqualTo(registered);
        // A real change: activity, at the (test) clock's time.
        assertThat(t.client().patch("/api/v1/account", Map.of("displayName", "Active Person")).status()).isEqualTo(200);
        assertThat(lastActivity(t.id())).isAfter(registered);
        // Signing out isn't activity either.
        Instant before = lastActivity(t.id());
        clock.advance(Duration.ofMinutes(5));
        t.client().post("/api/v1/auth/logout", null);
        assertThat(lastActivity(t.id())).isEqualTo(before);
        // An interactive sign-in is.
        ApiClient again = new ApiClient(port);
        assertThat(again.post("/api/v1/auth/login", Map.of("email", t.email(), "password", PASSWORD)).status()).isEqualTo(200);
        assertThat(lastActivity(t.id())).isAfter(before);
    }

    @Test
    void backgroundWorkIsNotActivity() {
        Trainee t = register("bg");
        Instant at = lastActivity(t.id());
        clock.advance(Duration.ofMinutes(10));
        // A simulation session generates tickets in the background (heartbeat); that must not touch the account.
        t.client().simSignIn(t.environment(), BaselineFixture.ADMIN, BaselineFixture.ADMIN_PASSWORD);
        Instant afterSignIn = lastActivity(t.id());
        assertThat(afterSignIn).isAfter(at); // the person's own sign-in to the simulator is a real action
        cleanup.run(false);
        cleanup.run(true);
        assertThat(lastActivity(t.id())).isEqualTo(afterSignIn);
    }

    // ── the 7-day rule ──────────────────────────────────────────────────────────────

    @Test
    void anAccountIsDeletedOnlyAfterSevenFullDaysWithoutActivity() {
        Trainee t = register("seven");
        Trainee other = register("bystander");
        long otherRows = scopedRows(other.environment());
        assertThat(otherRows).isPositive();
        Instant now = clock.instant();

        setLastActivity(t.id(), now.minus(Duration.ofDays(7)).plusSeconds(30)); // 167 h 59 m 30 s
        cleanup.run(false);
        assertThat(live(t.id())).isTrue();

        clock.advance(Duration.ofSeconds(31)); // now 168 h and a second
        drain();
        assertThat(live(t.id())).isFalse();
        assertThat(environmentsOf(t.id())).isZero();
        assertThat(scopedRows(t.environment())).isZero();
        // Anonymized like a self-deletion; sessions gone; the audit trail says what and why, never who by address.
        assertThat(jdbc.sql("SELECT email FROM platform_account WHERE id = ?").param(t.id()).query(String.class).single()).startsWith("deleted-");
        assertThat(jdbc.sql("SELECT count(*) FROM spring_session WHERE principal_name = ?").param(t.id().toString()).query(Long.class).single()).isZero();
        assertThat(t.client().get("/api/v1/auth/me").status()).isEqualTo(401);
        var audit = jdbc.sql("SELECT action || ' ' || coalesce(details, '') FROM platform_audit_event WHERE target_id = ? AND action = 'ACCOUNT_DELETED_INACTIVE'")
                .param(t.id().toString()).query(String.class).list();
        assertThat(audit).hasSize(1);
        assertThat(audit.get(0)).doesNotContain(t.email()).doesNotContain("@");
        // The other trainee's account and environment are untouched.
        assertThat(live(other.id())).isTrue();
        assertThat(scopedRows(other.environment())).isEqualTo(otherRows);
        assertThat(other.client().get("/api/v1/environments/" + other.environment()).status()).isEqualTo(200);
    }

    @Test
    void dryRunCountsButChangesNothing() {
        Trainee t = register("dry");
        setLastActivity(t.id(), clock.instant().minus(Duration.ofDays(8)));
        var r = cleanup.run(true);
        assertThat(r.dryRun()).isTrue();
        assertThat(r.wouldDeleteInactive()).isGreaterThanOrEqualTo(1);
        assertThat(live(t.id())).isTrue();
        assertThat(environmentsOf(t.id())).isEqualTo(1);
        // It's eligible; tidy up so later runs in other tests don't count it.
        drain();
        assertThat(live(t.id())).isFalse();
    }

    @Test
    void administratorsProtectedAccountsAndAccountsFromBeforeThePolicyAreNeverDeleted() {
        Trainee admin = register("admin");
        jdbc.sql("UPDATE platform_account SET role = 'PLATFORM_ADMIN' WHERE id = ?").param(admin.id()).update();
        Trainee exempt = register("exempt");
        jdbc.sql("UPDATE platform_account SET retention_exempt = true WHERE id = ?").param(exempt.id()).update();
        Trainee legacy = register("legacy");
        jdbc.sql("UPDATE platform_account SET retention_applies_from = NULL WHERE id = ?").param(legacy.id()).update();
        Trainee developer = register("developer");
        jdbc.sql("UPDATE training_environment SET kind = 'DEVELOPER' WHERE id = ?").param(UUID.fromString(developer.environment())).update();
        Trainee disabled = register("disabled");
        jdbc.sql("UPDATE platform_account SET disabled_at = now() WHERE id = ?").param(disabled.id()).update();

        Instant ancient = clock.instant().minus(Duration.ofDays(400));
        for (Trainee t : List.of(admin, exempt, legacy, developer, disabled)) {
            jdbc.sql("UPDATE platform_account SET last_activity_at = ?, retention_applies_from = CASE WHEN retention_applies_from IS NULL THEN NULL ELSE ?::timestamptz END WHERE id = ?")
                    .params(Timestamp.from(ancient), Timestamp.from(ancient), t.id()).update();
        }
        cleanup.run(false);
        for (Trainee t : List.of(admin, exempt, legacy, developer, disabled)) {
            assertThat(live(t.id())).as(t.email()).isTrue();
            assertThat(environmentsOf(t.id())).as(t.email()).isEqualTo(1);
        }
        assertThat(admin.client().get("/api/v1/auth/me").json().at("/retention/exemptReason").asString()).isEqualTo("platform_admin");

        // Even forced: the cleanup refuses to delete a developer environment.
        assertThat(cleanup.begin(developer.id(), AccountCleanupService.Reason.INACTIVE)).isFalse();

        // The review lists the pre-policy account; applying gives it a full period from now, not a deletion.
        assertThat(review.pending()).anyMatch(r -> r.id().equals(legacy.id()) && !r.isProtected());
        review.apply();
        assertThat(review.pending()).noneMatch(r -> r.id().equals(legacy.id()));
        cleanup.run(false);
        assertThat(live(legacy.id())).isTrue();
        clock.advance(Duration.ofDays(7).plusMinutes(1));
        drain();
        assertThat(live(legacy.id())).isFalse();
        jdbc.sql("UPDATE training_environment SET kind = 'TRAINEE' WHERE id = ?").param(UUID.fromString(developer.environment())).update();
        jdbc.sql("UPDATE platform_account SET disabled_at = NULL WHERE id = ?").param(disabled.id()).update();
    }

    @Test
    void aReminderIsQueuedOnceAboutADayBefore() {
        Trainee t = register("warn");
        jdbc.sql("UPDATE platform_account SET email_verified_at = now() WHERE id = ?").param(t.id()).update();
        String subject = "%will be deleted soon";
        setLastActivity(t.id(), clock.instant().minus(Duration.ofDays(5)));
        cleanup.run(false);
        assertThat(mails(t.email(), subject)).isZero();

        setLastActivity(t.id(), clock.instant().minus(Duration.ofDays(6)).minus(Duration.ofHours(1)));
        cleanup.run(false);
        cleanup.run(false);
        assertThat(mails(t.email(), subject)).isEqualTo(1);
        assertThat(live(t.id())).isTrue();

        // Activity resets it: the next inactive stretch gets its own reminder.
        clock.advance(Duration.ofMinutes(2));
        assertThat(t.client().patch("/api/v1/account", Map.of("displayName", "Back again")).status()).isEqualTo(200);
        assertThat(jdbc.sql("SELECT inactivity_warning_sent_at IS NULL FROM platform_account WHERE id = ?").param(t.id()).query(Boolean.class).single()).isTrue();
    }

    private long mails(String email, String subject) {
        return jdbc.sql("SELECT count(*) FROM platform_mail_outbox WHERE to_address = ? AND subject LIKE ?").params(email, subject).query(Long.class).single();
    }

    @Test
    void aSignInThatWinsTheRaceKeepsTheAccount() throws Exception {
        Trainee t = register("race");
        setLastActivity(t.id(), clock.instant().minus(Duration.ofDays(8)));
        CountDownLatch locked = new CountDownLatch(1);
        CountDownLatch release = new CountDownLatch(1);
        // A sign-in in progress: it holds the account row (as AuthService.authenticate does) and records activity.
        CompletableFuture<Void> signIn = CompletableFuture.runAsync(() -> tx.executeWithoutResult(s -> {
            jdbc.sql("SELECT id FROM platform_account WHERE id = ? FOR UPDATE").param(t.id()).query(UUID.class).single();
            locked.countDown();
            try {
                release.await(10, TimeUnit.SECONDS);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
            jdbc.sql("UPDATE platform_account SET last_activity_at = ? WHERE id = ?").params(Timestamp.from(clock.instant()), t.id()).update();
        }));
        assertThat(locked.await(10, TimeUnit.SECONDS)).isTrue();
        CompletableFuture<Boolean> decide = CompletableFuture.supplyAsync(() -> cleanup.begin(t.id(), AccountCleanupService.Reason.INACTIVE));
        Thread.sleep(300);
        assertThat(decide).isNotDone(); // the cleanup waits for the sign-in
        release.countDown();
        signIn.get(10, TimeUnit.SECONDS);
        assertThat(decide.get(10, TimeUnit.SECONDS)).isFalse(); // re-checked under the lock: no longer eligible
        assertThat(live(t.id())).isTrue();
        assertThat(t.client().get("/api/v1/auth/me").status()).isEqualTo(200);
    }

    @Test
    void onceDeletionHasBegunASignInIsRefused() {
        Trainee t = register("late");
        setLastActivity(t.id(), clock.instant().minus(Duration.ofDays(8)));
        assertThat(cleanup.begin(t.id(), AccountCleanupService.Reason.INACTIVE)).isTrue();
        assertThat(new ApiClient(port).post("/api/v1/auth/login", Map.of("email", t.email(), "password", PASSWORD)).status()).isEqualTo(401);
        assertThat(t.client().get("/api/v1/auth/me").status()).isEqualTo(401);
        drain();
        assertThat(live(t.id())).isFalse();
    }

    @Test
    void anInterruptedDeletionIsFinishedByTheNextRun() {
        Trainee t = register("crash");
        setLastActivity(t.id(), clock.instant().minus(Duration.ofDays(9)));
        // Interrupted after deciding, and after the environment was marked but before it was removed.
        assertThat(cleanup.begin(t.id(), AccountCleanupService.Reason.INACTIVE)).isTrue();
        jdbc.sql("UPDATE training_environment SET status = 'DELETING' WHERE id = ?").param(UUID.fromString(t.environment())).update();
        // And a stale lease from the crashed run, already expired.
        jdbc.sql("INSERT INTO platform_job_lease (name, holder, expires_at) VALUES (?, 'crashed', ?) ON CONFLICT (name) DO UPDATE SET holder = 'crashed', expires_at = excluded.expires_at")
                .params(AccountCleanupService.LEASE, Timestamp.from(clock.instant().minusSeconds(1))).update();

        assertThat(cleanup.run(false).ran()).isTrue(); // the expired lease doesn't block it
        drain();
        assertThat(live(t.id())).isFalse();
        assertThat(environmentsOf(t.id())).isZero();
        // Idempotent: running again finds nothing to do for it and changes nothing.
        cleanup.run(false);
        assertThat(jdbc.sql("SELECT count(*) FROM platform_audit_event WHERE target_id = ? AND action = 'ACCOUNT_DELETED_INACTIVE'")
                .param(t.id().toString()).query(Long.class).single()).isEqualTo(1);
    }

    @Test
    void runsNeverOverlap() {
        jdbc.sql("INSERT INTO platform_job_lease (name, holder, expires_at) VALUES (?, 'other', ?) ON CONFLICT (name) DO UPDATE SET holder = 'other', expires_at = excluded.expires_at")
                .params(AccountCleanupService.LEASE, Timestamp.from(clock.instant().plus(Duration.ofMinutes(5)))).update();
        assertThat(cleanup.run(false).ran()).isFalse();
        jdbc.sql("DELETE FROM platform_job_lease WHERE name = ?").param(AccountCleanupService.LEASE).update();
        assertThat(cleanup.run(false).ran()).isTrue();
    }

    @Autowired
    JobLease leases;

    @Test
    void aLeaseHeldAtShutdownIsGivenBackSoTheRestartedServerResumesAtOnce() {
        String other = "test-shutdown-" + UUID.randomUUID();
        var lease = leases.tryAcquire(other, Duration.ofMinutes(15));
        assertThat(lease).isNotNull();
        assertThat(leases.tryAcquire(other, Duration.ofMinutes(15))).isNull(); // held: a second run would skip
        leases.releaseHeldOnShutdown(); // what a graceful stop does mid-run
        var next = leases.tryAcquire(other, Duration.ofMinutes(15));
        assertThat(next).isNotNull();
        next.close();
        assertThat(jdbc.sql("SELECT count(*) FROM platform_job_lease WHERE name = ?").param(other).query(Long.class).single()).isZero();
    }

    @Test
    void snapshotsAndTheirFilesGoWithTheAccount() throws Exception {
        Trainee t = register("snap");
        var snap = t.client().post("/api/v1/environments/" + t.environment() + "/snapshots", Map.of("name", "before"));
        assertThat(snap.status()).isEqualTo(201);
        String key = jdbc.sql("SELECT storage_key FROM environment_snapshot WHERE id = ?").param(UUID.fromString(snap.text("/id"))).query(String.class).single();
        assertThat(store.exists(key)).isTrue();
        // Background work in flight: a running simulation (arrivals, sweeps, automation all stop with the environment).
        t.client().simSignIn(t.environment(), BaselineFixture.ADMIN, BaselineFixture.ADMIN_PASSWORD);
        t.client().post("/api/v1/environments/" + t.environment() + "/simulation/start", Map.of("difficulty", "EASY"));

        setLastActivity(t.id(), clock.instant().minus(Duration.ofDays(8)));
        drain();
        assertThat(live(t.id())).isFalse();
        assertThat(jdbc.sql("SELECT count(*) FROM environment_snapshot WHERE storage_key = ?").param(key).query(Long.class).single()).isZero();
        assertThat(store.exists(key)).isFalse();
        assertThat(jdbc.sql("SELECT count(*) FROM snapshot_object_deletion WHERE storage_key = ?").param(key).query(Long.class).single()).isZero();
        assertThat(scopedRows(t.environment())).isZero();
    }

    // ── sessions ────────────────────────────────────────────────────────────────────

    @Test
    void sessionsAreStoredAndEndSevenDaysAfterSignInWithoutTouchingTheAccount() {
        Trainee t = register("session");
        assertThat(jdbc.sql("SELECT count(*) FROM spring_session WHERE principal_name = ?").param(t.id().toString()).query(Long.class).single())
                .isEqualTo(1);
        clock.advance(Duration.ofDays(6).plusHours(23));
        assertThat(t.client().patch("/api/v1/account", Map.of("displayName", "Still here")).status()).isEqualTo(200);
        clock.advance(Duration.ofHours(1).plusMinutes(1)); // 7 days after sign-in, though active an hour ago
        assertThat(t.client().get("/api/v1/auth/me").status()).isEqualTo(401);
        // An ended session is not a reason to delete anything: the account is fine and signs in again.
        cleanup.run(false);
        assertThat(live(t.id())).isTrue();
        assertThat(new ApiClient(port).post("/api/v1/auth/login", Map.of("email", t.email(), "password", PASSWORD)).status()).isEqualTo(200);
    }

    // ── guests ──────────────────────────────────────────────────────────────────────

    @Test
    void twoGuestsGetSeparateAccountsAndEnvironmentsAndLandInTheSimulator() {
        ApiClient a = guest();
        ApiClient b = guest();
        var meA = a.get("/api/v1/auth/me").json();
        var meB = b.get("/api/v1/auth/me").json();
        assertThat(meA.get("guest").asBoolean()).isTrue();
        assertThat(meA.get("role").asString()).isEqualTo("GUEST");
        assertThat(meA.get("email").isNull()).isTrue();
        assertThat(meA.get("expiresAt").asString()).isNotBlank();
        assertThat(meA.get("accountId").asString()).isNotEqualTo(meB.get("accountId").asString());
        String envA = meA.get("activeEnvironmentId").asString();
        String envB = meB.get("activeEnvironmentId").asString();
        assertThat(envA).isNotEqualTo(envB);
        // Already signed into its own simulated administrator.
        assertThat(a.get("/api/v1/environments/" + envA + "/sim-session").json().at("/operator/role").asString()).isEqualTo("ADMIN");
        assertThat(a.get("/api/v1/environments/" + envA + "/tickets").status()).isEqualTo(200);
        // Never the other's.
        assertThat(a.get("/api/v1/environments/" + envB + "/tickets").status()).isEqualTo(404);
        assertThat(b.get("/api/v1/environments/" + envA).status()).isEqualTo(404);
        assertThat(a.get("/api/v1/environments").json().size()).isEqualTo(1);
    }

    @Test
    void guestsAndRegisteredAccountsNeverSeeEachOther() {
        ApiClient g = guest();
        String guestEnv = g.get("/api/v1/auth/me").json().get("activeEnvironmentId").asString();
        Trainee t = register("neighbour");
        assertThat(t.client().get("/api/v1/environments/" + guestEnv + "/tickets").status()).isEqualTo(404);
        assertThat(g.get("/api/v1/environments/" + t.environment() + "/tickets").status()).isEqualTo(404);
    }

    @Test
    void guestsAreRestricted() {
        ApiClient g = guest();
        String env = g.get("/api/v1/auth/me").json().get("activeEnvironmentId").asString();
        for (var r : List.of(
                g.post("/api/v1/environments", Map.of("name", "another")),
                g.post("/api/v1/environments/" + env + "/snapshots", Map.of("name", "x")),
                g.post("/api/v1/environments/" + env + "/reset", null),
                g.post("/api/v1/environments/" + env + "/customization/apply", Map.of()),
                g.post("/api/v1/auth/password", Map.of("currentPassword", "x", "newPassword", "y")),
                g.patch("/api/v1/account", Map.of("displayName", "x")),
                g.delete("/api/v1/account", Map.of("password", "x", "confirmation", "DELETE")))) {
            assertThat(r.status()).as(r.body()).isEqualTo(403);
            assertThat(r.text("/code")).isEqualTo("guest_restricted");
        }
        var adminCall = g.get("/api/v1/admin/overview");
        assertThat(adminCall.status()).isEqualTo(403);
        // A guest has no password: it can't sign in with the platform form.
        String email = jdbc.sql("SELECT email FROM platform_account WHERE id = ?")
                .param(UUID.fromString(g.get("/api/v1/auth/me").json().get("accountId").asString())).query(String.class).single();
        assertThat(new ApiClient(port).post("/api/v1/auth/login", Map.of("email", email, "password", "anything at all")).status()).isEqualTo(401);
        // Guests aren't listed as accounts and can't be promoted.
        Trainee admin = register("guestadmin");
        jdbc.sql("UPDATE platform_account SET role = 'PLATFORM_ADMIN' WHERE id = ?").param(admin.id()).update();
        ApiClient adm = new ApiClient(port);
        adm.post("/api/v1/auth/login", Map.of("email", admin.email(), "password", PASSWORD));
        String guestId = g.get("/api/v1/auth/me").json().get("accountId").asString();
        assertThat(adm.get("/api/v1/admin/accounts").body()).doesNotContain(guestId);
        assertThat(adm.put("/api/v1/admin/accounts/" + guestId + "/role", Map.of("role", "PLATFORM_ADMIN")).status()).isEqualTo(404);
        jdbc.sql("UPDATE platform_account SET role = 'TRAINEE' WHERE id = ?").param(admin.id()).update();
    }

    @Test
    void aGuestExpiresAfter24HoursAndEverythingGoes() {
        ApiClient g = guest();
        var me = g.get("/api/v1/auth/me").json();
        UUID id = UUID.fromString(me.get("accountId").asString());
        String env = me.get("activeEnvironmentId").asString();
        Trainee bystander = register("survivor");
        long bystanderRows = scopedRows(bystander.environment());

        clock.advance(Duration.ofHours(23));
        cleanup.run(false);
        assertThat(g.get("/api/v1/auth/me").status()).isEqualTo(200);

        clock.advance(Duration.ofHours(1).plusMinutes(1));
        assertThat(g.get("/api/v1/auth/me").status()).isEqualTo(401); // the session ends at expiry, before cleanup
        drain();
        assertThat(jdbc.sql("SELECT count(*) FROM platform_account WHERE id = ?").param(id).query(Long.class).single()).isZero();
        assertThat(jdbc.sql("SELECT count(*) FROM training_environment WHERE id = ?").param(UUID.fromString(env)).query(Long.class).single()).isZero();
        assertThat(scopedRows(env)).isZero();
        assertThat(jdbc.sql("SELECT count(*) FROM spring_session WHERE principal_name = ?").param(id.toString()).query(Long.class).single()).isZero();
        assertThat(live(bystander.id())).isTrue();
        assertThat(scopedRows(bystander.environment())).isEqualTo(bystanderRows);
    }

    private String simAdminHash(String env) {
        return tx.execute(st -> {
            jdbc.sql("SELECT set_config('app.environment_id', ?, true)").param(env).query(String.class).single();
            return jdbc.sql("SELECT string_agg(password_hash || coalesce(disabled_at::text, ''), ',' ORDER BY id) FROM sim_operator WHERE environment_id = ? AND role = 'ADMIN'")
                    .param(UUID.fromString(env)).query(String.class).single();
        });
    }

    @Test
    void aGuestGetsBackIntoItsOwnSimulatorWithoutAPassword() {
        ApiClient a = guest();
        ApiClient b = guest();
        String envA = a.get("/api/v1/auth/me").json().get("activeEnvironmentId").asString();
        String envB = b.get("/api/v1/auth/me").json().get("activeEnvironmentId").asString();
        String bBefore = simAdminHash(envB);

        // Signed out of the simulated organization, and even locked out there (administrator disabled).
        assertThat(a.delete("/api/v1/environments/" + envA + "/sim-session").status()).isIn(200, 204);
        assertThat(a.get("/api/v1/environments/" + envA + "/sim-session").json().get("operator").isNull()).isTrue();
        tx.executeWithoutResult(st -> {
            jdbc.sql("SELECT set_config('app.environment_id', ?, true)").param(envA).query(String.class).single();
            jdbc.sql("UPDATE sim_operator SET disabled_at = now() WHERE environment_id = ? AND role = 'ADMIN'").param(UUID.fromString(envA)).update();
        });

        var resumed = a.post("/api/v1/guest/resume-simulator", null);
        assertThat(resumed.status()).as(resumed.body()).isEqualTo(200);
        assertThat(resumed.text("/environmentId")).isEqualTo(envA);
        assertThat(resumed.text("/redirect")).isEqualTo("/desktop");
        assertThat(a.get("/api/v1/environments/" + envA + "/sim-session").json().at("/operator/role").asString()).isEqualTo("ADMIN");
        assertThat(a.get("/api/v1/environments/" + envA + "/tickets").status()).isEqualTo(200);
        // Only its own environment: guest B's administrator is untouched, and B is unaffected.
        assertThat(simAdminHash(envB)).isEqualTo(bBefore);
        assertThat(b.get("/api/v1/environments/" + envB + "/sim-session").json().at("/operator/role").asString()).isEqualTo("ADMIN");
        // Not for registered accounts, nor for anyone signed out.
        Trainee t = register("noresume");
        assertThat(t.client().post("/api/v1/guest/resume-simulator", null).status()).isEqualTo(403);
        assertThat(new ApiClient(port).post("/api/v1/guest/resume-simulator", null).status()).isEqualTo(401);
    }

    @Test
    void aGuestCanEndTheDemoEarly() {
        ApiClient g = guest();
        UUID id = UUID.fromString(g.get("/api/v1/auth/me").json().get("accountId").asString());
        assertThat(g.post("/api/v1/guest/end", null).status()).isEqualTo(204);
        assertThat(jdbc.sql("SELECT count(*) FROM platform_account WHERE id = ?").param(id).query(Long.class).single()).isZero();
        assertThat(g.get("/api/v1/auth/me").status()).isEqualTo(401);
        // A registered account can't use it.
        Trainee t = register("notguest");
        assertThat(t.client().post("/api/v1/guest/end", null).status()).isEqualTo(403);
        assertThat(live(t.id())).isTrue();
    }

    @Test
    void theProofOfWorkIsRequiredAndSingleUse() {
        ApiClient c = new ApiClient(port);
        var ch = c.post("/api/v1/guest/challenge", null);
        String challenge = ch.text("/challenge");
        // A wrong answer (checked to be wrong: at the test's low difficulty a fixed guess could be right by chance).
        int bits = ch.json().get("difficulty").asInt();
        String wrong = java.util.stream.IntStream.range(0, 1000).mapToObj(i -> "wrong" + i)
                .filter(w -> !zeroBits(challenge + ":" + w, bits)).findFirst().orElseThrow();
        assertThat(c.post("/api/v1/guest/start", Map.of("challenge", challenge, "solution", wrong)).status()).isEqualTo(400);
        assertThat(c.post("/api/v1/guest/start", Map.of("challenge", "forged.challenge", "solution", "0")).status()).isEqualTo(400);
        String solution = GuestChallenges.solve(challenge, ch.json().get("difficulty").asInt());
        assertThat(c.post("/api/v1/guest/start", Map.of("challenge", challenge, "solution", solution)).status()).isEqualTo(200);
        assertThat(new ApiClient(port).post("/api/v1/guest/start", Map.of("challenge", challenge, "solution", solution)).status()).isEqualTo(400);
    }

    private static boolean zeroBits(String s, int bits) {
        try {
            byte[] h = java.security.MessageDigest.getInstance("SHA-256").digest(s.getBytes(java.nio.charset.StandardCharsets.UTF_8));
            for (int i = 0; i < bits; i++) if ((h[i / 8] & (0x80 >>> (i % 8))) != 0) return false;
            return true;
        } catch (java.security.NoSuchAlgorithmException e) {
            throw new IllegalStateException(e);
        }
    }

    @Test
    void creationLimitsAnswerWithoutRevealingAnything() {
        // Pretend this address (all test clients are 127.0.0.1) and then everyone has just made many demos.
        Timestamp now = Timestamp.from(clock.instant());
        jdbc.sql("INSERT INTO platform_audit_event (occurred_at, action, target_type, success, remote_addr) SELECT ?, 'GUEST_CREATED', 'PlatformAccount', true, '127.0.0.1' FROM generate_series(1, 1000)")
                .param(now).update();
        ApiClient c = new ApiClient(port);
        var ch = c.post("/api/v1/guest/challenge", null);
        var limited = c.post("/api/v1/guest/start", Map.of("challenge", ch.text("/challenge"),
                "solution", GuestChallenges.solve(ch.text("/challenge"), ch.json().get("difficulty").asInt())));
        assertThat(limited.status()).isEqualTo(429);
        assertThat(limited.text("/detail")).doesNotContainPattern("\\d");

        clock.advance(Duration.ofHours(2));
        jdbc.sql("INSERT INTO platform_audit_event (occurred_at, action, target_type, success, remote_addr) SELECT ?, 'GUEST_CREATED', 'PlatformAccount', true, '10.9.8.7' FROM generate_series(1, 1000)")
                .param(Timestamp.from(clock.instant())).update();
        ch = c.post("/api/v1/guest/challenge", null);
        var busy = c.post("/api/v1/guest/start", Map.of("challenge", ch.text("/challenge"),
                "solution", GuestChallenges.solve(ch.text("/challenge"), ch.json().get("difficulty").asInt())));
        assertThat(busy.status()).isEqualTo(503);
        assertThat(busy.text("/code")).isEqualTo("guest_capacity");
        assertThat(busy.text("/detail")).doesNotContainPattern("\\d");
        clock.advance(Duration.ofHours(2)); // the window passes for the other tests
    }
}
