package io.mrta.simulator.platform.retention;

import static org.assertj.core.api.Assertions.assertThat;

import io.mrta.simulator.platform.auth.AccountSessionFilter;
import io.mrta.simulator.platform.auth.QualifyingActivityFilter;
import io.mrta.simulator.platform.guest.GuestChallenges;
import io.mrta.simulator.platform.guest.GuestRestrictionFilter;
import io.mrta.simulator.support.TestClock;
import java.time.Duration;
import java.time.Instant;
import org.junit.jupiter.api.Test;

/** The pure rules behind the policy: what counts as activity, the 7-day arithmetic, session age, guest limits. */
class RetentionRulesTest {

    @Test
    void onlySuccessfulStateChangingApiRequestsQualify() {
        assertThat(QualifyingActivityFilter.qualifies("POST", "/api/v1/environments/x/tickets", 201)).isTrue();
        assertThat(QualifyingActivityFilter.qualifies("PATCH", "/api/v1/account", 200)).isTrue();
        assertThat(QualifyingActivityFilter.qualifies("DELETE", "/api/v1/environments/x/snapshots/y", 204)).isTrue();
        assertThat(QualifyingActivityFilter.qualifies("GET", "/api/v1/environments/x/tickets", 200)).isFalse();
        assertThat(QualifyingActivityFilter.qualifies("GET", "/api/v1/environments/x/tickets/events", 200)).isFalse();
        assertThat(QualifyingActivityFilter.qualifies("HEAD", "/api/v1/auth/me", 200)).isFalse();
        assertThat(QualifyingActivityFilter.qualifies("OPTIONS", "/api/v1/account", 200)).isFalse();
        assertThat(QualifyingActivityFilter.qualifies("POST", "/api/v1/auth/logout", 204)).isFalse();
        assertThat(QualifyingActivityFilter.qualifies("POST", "/api/v1/environments/x/tickets", 400)).isFalse();
        assertThat(QualifyingActivityFilter.qualifies("POST", "/api/v1/environments/x/tickets", 500)).isFalse();
        assertThat(QualifyingActivityFilter.qualifies("POST", "/actuator/anything", 200)).isFalse();
    }

    @Test
    void deletionIsExactlySevenDaysAfterTheLaterOfActivityAndPolicyStart() {
        RetentionPolicy p = new RetentionPolicy(Duration.ofDays(7), Duration.ofDays(1), null);
        Instant start = Instant.parse("2026-12-01T00:00:00Z");
        assertThat(p.deletionAfter(null, start)).isEqualTo(Instant.parse("2026-12-08T00:00:00Z"));
        assertThat(p.deletionAfter(start.plus(Duration.ofHours(30)), start)).isEqualTo(Instant.parse("2026-12-09T06:00:00Z"));
        // Activity recorded before the policy applied (existing accounts) never shortens the grace period.
        assertThat(p.deletionAfter(start.minus(Duration.ofDays(30)), start)).isEqualTo(Instant.parse("2026-12-08T00:00:00Z"));
        assertThat(Duration.between(start, p.deletionAfter(null, start)).toHours()).isEqualTo(168);
    }

    @Test
    void thresholdAndWarningAreValidated() {
        org.assertj.core.api.Assertions.assertThatThrownBy(() -> new RetentionPolicy(Duration.ofHours(1), Duration.ZERO, null))
                .isInstanceOf(IllegalArgumentException.class);
        org.assertj.core.api.Assertions.assertThatThrownBy(() -> new RetentionPolicy(Duration.ofDays(7), Duration.ofDays(7), null))
                .isInstanceOf(IllegalArgumentException.class);
    }

    @Test
    void sessionsEndSevenDaysAfterSignIn() {
        Instant signedIn = Instant.parse("2026-12-01T10:00:00Z");
        Duration max = Duration.ofDays(7);
        assertThat(AccountSessionFilter.tooOld(signedIn.toEpochMilli(), 0, signedIn.plus(Duration.ofDays(7)).minusMillis(1), max)).isFalse();
        assertThat(AccountSessionFilter.tooOld(signedIn.toEpochMilli(), 0, signedIn.plus(Duration.ofDays(7)), max)).isTrue();
        // Sessions from before the attribute existed count from their creation.
        assertThat(AccountSessionFilter.tooOld(null, signedIn.toEpochMilli(), signedIn.plus(Duration.ofDays(8)), max)).isTrue();
    }

    @Test
    void guestRestrictions() {
        assertThat(GuestRestrictionFilter.refused("POST", "/api/v1/environments")).isTrue();
        assertThat(GuestRestrictionFilter.refused("POST", "/api/v1/environments/e/snapshots")).isTrue();
        assertThat(GuestRestrictionFilter.refused("POST", "/api/v1/environments/e/snapshots/s/restore")).isTrue();
        assertThat(GuestRestrictionFilter.refused("POST", "/api/v1/environments/e/customization/apply")).isTrue();
        assertThat(GuestRestrictionFilter.refused("GET", "/api/v1/admin/overview")).isTrue();
        assertThat(GuestRestrictionFilter.refused("DELETE", "/api/v1/account")).isTrue();
        assertThat(GuestRestrictionFilter.refused("DELETE", "/api/v1/environments/e")).isTrue();
        assertThat(GuestRestrictionFilter.refused("DELETE", "/api/v1/environments/e/tickets/t/attachments/a")).isFalse();
        // Their own simulator works.
        assertThat(GuestRestrictionFilter.refused("POST", "/api/v1/environments/e/tickets")).isFalse();
        assertThat(GuestRestrictionFilter.refused("POST", "/api/v1/environments/e/activate")).isFalse();
        assertThat(GuestRestrictionFilter.refused("GET", "/api/v1/environments/e/snapshots")).isFalse();
        assertThat(GuestRestrictionFilter.refused("POST", "/api/v1/guest/end")).isFalse();
    }

    @Test
    void proofOfWork() {
        TestClock clock = new TestClock();
        GuestChallenges c = new GuestChallenges(8, clock);
        var ch = c.issue();
        String solution = GuestChallenges.solve(ch.challenge(), ch.difficulty());
        assertThat(c.redeem(ch.challenge(), solution)).isTrue();
        assertThat(c.redeem(ch.challenge(), solution)).isFalse(); // once
        var late = c.issue();
        String s2 = GuestChallenges.solve(late.challenge(), late.difficulty());
        clock.advance(Duration.ofMinutes(6));
        assertThat(c.redeem(late.challenge(), s2)).isFalse(); // expired
        var other = new GuestChallenges(8, clock).issue(); // another key: not ours
        assertThat(c.redeem(other.challenge(), GuestChallenges.solve(other.challenge(), 8))).isFalse();
    }
}
