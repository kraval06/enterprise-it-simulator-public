package io.mrta.simulator.scenarios;

import static org.assertj.core.api.Assertions.assertThat;

import org.junit.jupiter.api.Test;

/** Reference values from src/lib/rng.ts (node): the port must be bit-exact. */
class RngTest {

    private static final Object[][] CASES = {
        { 0L, 0.26642920868471265, 0.0003297457005828619, 0.2232720274478197, 2929952722L, 1477841087L },
        { 1L, 0.6270739405881613, 0.002735721180215478, 0.5274470399599522, 2929952691L, 1477841056L },
        { 42L, 0.6011037519201636, 0.44829055899754167, 0.8524657934904099, 2929951544L, 1477839909L },
        { 2147483647L, 0.4290980885270983, 0.12713524978607893, 0.3852774982806295, 3711175909L, 2259064274L },
        { 123456789L, 0.2577907438389957, 0.9707721115555614, 0.7853280142880976, 437627711L, 3280483372L },
    };

    @Test
    void matchesTheLegacyGenerator() {
        for (Object[] c : CASES) {
            long seed = (Long) c[0];
            Rng r = new Rng(seed);
            assertThat(r.next()).isEqualTo((Double) c[1]);
            assertThat(r.next()).isEqualTo((Double) c[2]);
            assertThat(r.next()).isEqualTo((Double) c[3]);
            assertThat(Rng.seedFor(seed, 0)).isEqualTo((Long) c[4]);
            assertThat(Rng.seedFor(seed, 7)).isEqualTo((Long) c[5]);
        }
    }
}
