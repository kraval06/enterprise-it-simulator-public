package io.mrta.simulator.platform.auth;

import io.mrta.simulator.common.api.ApiException;
import org.springframework.http.HttpStatus;
import org.springframework.security.core.Authentication;
import org.springframework.security.core.context.SecurityContextHolder;

/** The signed-in platform principal for the current request. */
public final class CurrentPlatformUser {

    private CurrentPlatformUser() {
    }

    public static PlatformPrincipal require() {
        Authentication auth = SecurityContextHolder.getContext().getAuthentication();
        if (auth != null && auth.getPrincipal() instanceof PlatformPrincipal p) {
            return p;
        }
        throw new ApiException(HttpStatus.UNAUTHORIZED, "unauthenticated", "Sign in required");
    }
}
