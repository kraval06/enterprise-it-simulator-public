package io.mrta.simulator.sessions;

import static org.assertj.core.api.Assertions.assertThat;

import io.mrta.simulator.scenarios.Rng;
import java.util.List;
import org.junit.jupiter.api.Test;

/** Reference values computed by the legacy src/lib/workload.ts and src/lib/sessionTimeline.ts under Node. */
class WorkloadTest {

    @Test
    void arrivalDelaysMatchLegacy() {
        Object[][] expected = {
            {"EASY", 0, 84.69682233408093}, {"EASY", 1, 257.58984280750155}, {"EASY", 5, 476.4949469268322}, {"EASY", 8, 693.9032843371388}, {"EASY", 14, null},
            {"MEDIUM", 0, 30.29034263920039}, {"MEDIUM", 1, 103.59407497104257}, {"MEDIUM", 5, 217.85802312195304}, {"MEDIUM", 8, 184.34410831891},
            {"MEDIUM", 14, 324.68644585926086}, {"MEDIUM", 20, null}, {"HARD", 0, 9.116137055680156}, {"HARD", 1, 31.847249093698334},
            {"HARD", 5, 62.922418024390936}, {"HARD", 8, 51.81004513287916}, {"HARD", 14, 78.22881528642029}, {"HARD", 20, 77.84945908002555}, {"HARD", 40, null}};
        for (Object[] e : expected) {
            int actionable = (Integer) e[1];
            Rng rng = new Rng(Rng.seedFor(12345 ^ 0x5bd1e995, actionable));
            assertThat(Workload.arrivalDelaySeconds(Workload.defaults().get((String) e[0]), actionable, rng::next)).as("%s %s", e[0], e[1]).isEqualTo(e[2]);
        }
    }

    @Test
    void storedOverridesResolveLikeLegacy() {
        var c = Workload.resolve("{\"EASY\":{\"initialTickets\":\"7\",\"normalIntervalSec\":[1,\"x\"],\"tierWeights\":{\"BASIC\":5}},\"HARD\":{\"maxActionable\":null}}");
        assertThat(Workload.toJson(c).toString()).isEqualTo("{\"EASY\":{\"initialTickets\":7,\"normalIntervalSec\":[300,480],\"emptyQueueIntervalSec\":[60,120],"
                + "\"targetBacklog\":[3,6],\"maxActionable\":10,\"tierWeights\":{\"BASIC\":5,\"INTERMEDIATE\":20,\"ADVANCED\":0},\"replyDelaySec\":[3,10]},"
                + "\"MEDIUM\":{\"initialTickets\":8,\"normalIntervalSec\":[120,240],\"emptyQueueIntervalSec\":[20,45],\"targetBacklog\":[6,12],\"maxActionable\":18,"
                + "\"tierWeights\":{\"BASIC\":50,\"INTERMEDIATE\":38,\"ADVANCED\":12},\"replyDelaySec\":[5,20]},\"HARD\":{\"initialTickets\":12,"
                + "\"normalIntervalSec\":[30,90],\"emptyQueueIntervalSec\":[5,15],\"targetBacklog\":[12,25],\"maxActionable\":0,"
                + "\"tierWeights\":{\"BASIC\":40,\"INTERMEDIATE\":32,\"ADVANCED\":28},\"replyDelaySec\":[10,45]}}");
        assertThat(Workload.resolve("not json")).containsOnlyKeys("EASY", "MEDIUM", "HARD");
    }

    @Test
    void validationMessagesMatchLegacy() {
        var easy = Workload.defaults().get("EASY");
        assertThat(Workload.validate(new Workload.Settings(easy.initialTickets(), easy.normalIntervalSec(), easy.emptyQueueIntervalSec(), easy.targetBacklog(), 6,
                easy.tierWeights(), easy.replyDelaySec()))).isEqualTo("Backlog cap must be above the target backlog maximum.");
        assertThat(Workload.validate(new Workload.Settings(easy.initialTickets(), new double[] {2, 9}, easy.emptyQueueIntervalSec(), easy.targetBacklog(),
                easy.maxActionable(), easy.tierWeights(), easy.replyDelaySec()))).isEqualTo("Normal interval must be between 5s and 3600s, with min ≤ max.");
        assertThat(Workload.validate(Workload.defaults().get("HARD"))).isNull();
    }

    @Test
    void timelineLabelsAndOffsetsMatchLegacy() {
        long[][] cases = {{0, 60000}, {7500, 60000}, {600000, 600000}, {75000, 600000}, {5400000, 28800000}, {3600000, 28800000}, {3725000, 7200000}};
        List<String> labels = java.util.Arrays.stream(cases).map(c -> SessionStatsService.formatTimelineOffset(c[0], c[1])).toList();
        assertThat(labels).containsExactly("0:00", "0:08", "10:00", "1:15", "1h 30m", "1h 0m", "1h 2m");
        assertThat(SessionStatsService.bucketOffsets(70001)).containsExactly(0L, 8750L, 17500L, 26250L, 35001L, 43751L, 52501L, 61251L);
    }
}
