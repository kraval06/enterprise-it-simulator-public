package io.mrta.simulator.common.tenancy;

import java.util.Optional;
import java.util.UUID;

/**
 * The training environment the current thread is acting for.
 *
 * <p>Set only by trusted server code: the request filter, after checking that the
 * signed-in platform account owns the environment, or a background job, for the
 * environment it claimed. Never taken from a browser-supplied value without that check.
 * {@link EnvironmentAwareTransactionManager} copies it into Postgres
 * ({@code app.environment_id}) at the start of every transaction, so row-level
 * security can enforce it too.
 *
 * <p>Usage: {@code try (var scope = EnvironmentContext.enter(envId)) { ... }}
 */
public final class EnvironmentContext {

    private static final ThreadLocal<UUID> CURRENT = new ThreadLocal<>();

    private EnvironmentContext() {
    }

    public static Optional<UUID> current() {
        return Optional.ofNullable(CURRENT.get());
    }

    /** The current environment, or an exception: for code that must never run unscoped. */
    public static UUID require() {
        UUID id = CURRENT.get();
        if (id == null) {
            throw new IllegalStateException("No training environment in scope");
        }
        return id;
    }

    /** Enters {@code environmentId} until the returned scope is closed (restores the previous one). */
    public static Scope enter(UUID environmentId) {
        if (environmentId == null) {
            throw new IllegalArgumentException("environmentId must not be null");
        }
        UUID previous = CURRENT.get();
        CURRENT.set(environmentId);
        return () -> {
            if (previous == null) {
                CURRENT.remove();
            } else {
                CURRENT.set(previous);
            }
        };
    }

    @FunctionalInterface
    public interface Scope extends AutoCloseable {
        @Override
        void close();
    }
}
