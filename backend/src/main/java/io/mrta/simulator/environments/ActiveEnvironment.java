package io.mrta.simulator.environments;

/**
 * The environment the browser is working in, kept in the platform session (never taken from
 * the browser). The legacy-shaped API ({@code /api/v1/sim/**}, i.e. the existing frontend's
 * {@code /api/**}) runs against it; ownership and readiness are re-checked on every request.
 */
public final class ActiveEnvironment {

    public static final String SESSION_KEY = "mrta.active.environment";

    private ActiveEnvironment() {
    }
}
