package io.mrta.simulator.platform.account;

/**
 * Real platform authority. Unrelated to any simulated enterprise role. GUEST: a temporary "Try Guest Demo" account
 * (no address, no password, one environment, deleted 24 hours after creation); it can never be promoted.
 */
public enum PlatformRole {
    TRAINEE,
    PLATFORM_ADMIN,
    GUEST
}
