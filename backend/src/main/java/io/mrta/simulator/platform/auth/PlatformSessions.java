package io.mrta.simulator.platform.auth;

import java.util.UUID;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Component;

/**
 * The persisted platform sessions (Spring Session JDBC), indexed by account id. Deleting an account removes its
 * sessions outright; bumping session_epoch (which every deletion also does) already makes any copy of them useless.
 */
@Component
public class PlatformSessions {

    private final JdbcClient jdbc;

    public PlatformSessions(JdbcClient jdbc) {
        this.jdbc = jdbc;
    }

    /** Removes every stored session of the account (attributes cascade). Returns how many. */
    public int revokeAll(UUID accountId) {
        return jdbc.sql("DELETE FROM spring_session WHERE principal_name = ?").param(accountId.toString()).update();
    }
}
