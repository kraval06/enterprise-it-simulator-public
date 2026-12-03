package io.mrta.simulator.monitoring;

import static org.junit.jupiter.api.Assertions.assertEquals;

import org.junit.jupiter.api.Test;

/**
 * The deterministic variation behind every reading must match the legacy JavaScript bit for bit (Math.imul FNV-1a over
 * UTF-16 code units, minute-interpolated waves, Math.round). Expected values were produced by running the legacy
 * functions in Node.
 */
class MonitoringMathTest {

    @Test
    void hashMatchesJavaScript() {
        assertEquals(0.5043428998906165, MonitoringService.hash(""));
        assertEquals(0.8908105595037341, MonitoringService.hash("a"));
        assertEquals(0.6822953103110194, MonitoringService.hash("cmx3iwik400ah3vvhfi8s5s4v:cpu"));
        assertEquals(0.3580030961893499, MonitoringService.hash("Zürich—é"));
    }

    @Test
    void waveMatchesJavaScript() {
        assertEquals(0.7400757793247932, MonitoringService.wave("cmx3iwik400ah3vvhfi8s5s4v:ping", 1796155044072L));
        assertEquals(0.8657555573154241, MonitoringService.wave("x:nic", 0));
        assertEquals(0.8618492785904052, MonitoringService.wave("x:nic", 59999));
    }

    @Test
    void roundMatchesMathRound() {
        assertEquals(2.35, MonitoringService.round(2.345, 2));
        assertEquals(1.3, MonitoringService.round(1.25));
        assertEquals(-1.2, MonitoringService.round(-1.25));
        assertEquals(0.2, MonitoringService.round(0.15, 1));
    }
}
