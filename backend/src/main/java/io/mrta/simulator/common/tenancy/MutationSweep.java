package io.mrta.simulator.common.tenancy;

import java.util.UUID;

/**
 * Work that runs after every successful state-changing request in an environment, before the
 * response is sent (legacy withApiErrors: processAdminActions → runLifecycleSweep →
 * projectTicketEvents). This is what makes "fix it in any console" resolve its ticket in the
 * same request. Implementations run in {@link org.springframework.core.annotation.Order} order,
 * with the environment in scope; a failure is logged and never fails the request (as in legacy).
 */
public interface MutationSweep {

    void afterMutation(UUID environmentId);
}
