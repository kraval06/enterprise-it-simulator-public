package io.mrta.simulator.platform.auth;

import io.mrta.simulator.platform.account.PlatformRole;
import java.io.Serializable;
import java.util.UUID;

/** Who is signed in to the platform. Stored in the HTTP session's security context. */
public record PlatformPrincipal(UUID accountId, String email, String displayName, PlatformRole role) implements Serializable {

    private static final long serialVersionUID = 1L;

    public boolean isPlatformAdmin() {
        return role == PlatformRole.PLATFORM_ADMIN;
    }

    public boolean isGuest() {
        return role == PlatformRole.GUEST;
    }

    /**
     * The account id. Spring Security uses it as the authentication's name, so the persisted session table indexes
     * sessions by account id (to revoke them all at once) and never stores the address.
     */
    @Override
    public String toString() {
        return accountId.toString();
    }
}
