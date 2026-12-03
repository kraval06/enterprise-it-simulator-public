package io.mrta.simulator.jobs;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

import io.mrta.simulator.common.tenancy.EnvironmentContext;
import io.mrta.simulator.conversations.ConversationService;
import io.mrta.simulator.environments.EnvironmentKind;
import io.mrta.simulator.environments.EnvironmentStatus;
import io.mrta.simulator.environments.TrainingEnvironment;
import io.mrta.simulator.environments.TrainingEnvironmentRepository;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.Test;
import org.springframework.transaction.PlatformTransactionManager;

/** Which environments the background jobs work on: unit test with Mockito, no database. */
class HeartbeatSchedulingTest {

    private static TrainingEnvironment env(EnvironmentKind kind, Instant lastActivity) {
        TrainingEnvironment e = new TrainingEnvironment(kind, kind == EnvironmentKind.TEMPLATE ? null : UUID.randomUUID(), kind + " env");
        e.touch(lastActivity);
        return e;
    }

    @Test
    void onlyRecentlyUsedNonTemplateEnvironmentsAreLive() {
        Instant now = Instant.parse("2026-12-02T12:00:00Z");
        Duration idle = Duration.ofMinutes(30);
        assertThat(Heartbeat.live(env(EnvironmentKind.TRAINEE, now.minusSeconds(60)), now, idle)).isTrue();
        assertThat(Heartbeat.live(env(EnvironmentKind.DEVELOPER, now.minus(idle)), now, idle)).isTrue();
        assertThat(Heartbeat.live(env(EnvironmentKind.TRAINEE, now.minus(idle).minusSeconds(1)), now, idle)).isFalse();
        assertThat(Heartbeat.live(env(EnvironmentKind.TEMPLATE, now), now, idle)).isFalse();
    }

    @Test
    void jobsRunOnlyForLiveEnvironmentsEachInsideItsOwnEnvironmentContext() throws Exception {
        TrainingEnvironment active = env(EnvironmentKind.TRAINEE, Instant.now());
        TrainingEnvironment idle = env(EnvironmentKind.TRAINEE, Instant.now().minus(Duration.ofHours(3)));
        TrainingEnvironment template = env(EnvironmentKind.TEMPLATE, Instant.now());
        TrainingEnvironment activeDeveloper = env(EnvironmentKind.DEVELOPER, Instant.now().minusSeconds(30));

        TrainingEnvironmentRepository repo = mock(TrainingEnvironmentRepository.class);
        when(repo.findByStatus(EnvironmentStatus.READY)).thenReturn(List.of(active, idle, template, activeDeveloper));
        ConversationService conversations = mock(ConversationService.class);
        Set<UUID> seen = ConcurrentHashMap.newKeySet();
        CountDownLatch done = new CountDownLatch(2);
        doAnswer(inv -> {
            seen.add(EnvironmentContext.require()); // the job sees exactly one environment: the one it was started for
            done.countDown();
            return null;
        }).when(conversations).processEmployeeReplies(any(), any());

        Heartbeat heartbeat = new Heartbeat(repo, conversations, null, null, null, null, null, null, null, null, null,
                mock(PlatformTransactionManager.class), null, 2, Duration.ofMinutes(30));
        try {
            heartbeat.employeeReplies();
            assertThat(done.await(5, TimeUnit.SECONDS)).isTrue();
            Thread.sleep(200); // nothing else arrives late
            assertThat(seen).containsExactlyInAnyOrder(active.getId(), activeDeveloper.getId());
        } finally {
            heartbeat.stop();
        }
    }
}
