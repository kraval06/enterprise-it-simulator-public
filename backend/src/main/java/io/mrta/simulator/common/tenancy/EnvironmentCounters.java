package io.mrta.simulator.common.tenancy;

import java.util.UUID;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Component;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;

/**
 * Per-environment sequential numbers (KB0001, INC0001001...). The first use of a
 * counter seeds it from the highest number already present (so imported data
 * continues its sequence). After that, {@code UPDATE ... RETURNING} hands out numbers
 * under a row lock: two concurrent callers can't get the same one, unlike the legacy max+1.
 */
@Component
public class EnvironmentCounters {

    private final JdbcClient jdbc;

    public EnvironmentCounters(JdbcClient jdbc) {
        this.jdbc = jdbc;
    }

    /**
     * @param seedSql a query returning the current highest number in this environment
     *                (bound parameter: environment id), used only the first time
     */
    @Transactional(propagation = Propagation.MANDATORY)
    public long next(UUID environmentId, String counter, String seedSql) {
        jdbc.sql("INSERT INTO environment_counter (environment_id, id, value) VALUES (?, ?, (" + seedSql + ")) ON CONFLICT DO NOTHING")
                .params(environmentId, counter, environmentId).update();
        return jdbc.sql("UPDATE environment_counter SET value = value + 1 WHERE environment_id = ? AND id = ? RETURNING value")
                .params(environmentId, counter).query(Long.class).single();
    }
}
