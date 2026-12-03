package io.mrta.simulator.simidentity;

import io.mrta.simulator.domain.model.Employee;
import java.time.Instant;

/**
 * A signed-in EMPLOYEE (self-service portal) login and the employee it is (legacy requireEmployee()). Portal
 * controllers take this instead of {@link SimActor}; staff routes refuse employee logins.
 */
public record PortalActor(SimActor actor, Employee employee, boolean mustChangePassword, Instant signedInAt) {
}
