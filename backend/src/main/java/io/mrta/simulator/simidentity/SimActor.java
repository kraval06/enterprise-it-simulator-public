package io.mrta.simulator.simidentity;

import java.util.UUID;

/**
 * The simulated operator acting in the current request (legacy {@code actor: Operator}).
 * Resolved by {@link SimActorArgumentResolver} from the simulated session of the
 * environment in scope. Controllers declare it as a parameter to require a simulated sign-in.
 */
public record SimActor(UUID environmentId, String id, String username, String displayName, SimRole role) {

    public boolean isAdmin() {
        return role == SimRole.ADMIN;
    }
}
