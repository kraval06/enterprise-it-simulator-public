package io.mrta.simulator.tickets;

import io.mrta.simulator.common.ids.Ids;
import io.mrta.simulator.common.tenancy.Db;
import io.mrta.simulator.simidentity.SimActor;
import io.mrta.simulator.simidentity.SimOperator;
import io.mrta.simulator.simidentity.SimOperatorRepository;
import io.mrta.simulator.simidentity.SimRole;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/**
 * Port of systemOperator.ts: the pseudo-operators the simulator acts as (never logins: isSystem,
 * and an unusable password hash, so sign-in refuses them).
 */
@Service
@Transactional
public class SystemOperators {

    public static final String SYSTEM_USERNAME = "system.monitor";
    public static final String AUTOMATION_USERNAME = "automation.support";
    public static final String AUTOMATION_NAME = "Automated Support";

    private final SimOperatorRepository operators;

    public SystemOperators(SimOperatorRepository operators) {
        this.operators = operators;
    }

    private SimOperator ensure(String username, String displayName) {
        return operators.findByEnvironmentIdAndUsername(Db.env(), username).orElseGet(() -> {
            SimOperator op = new SimOperator(Db.env(), Ids.newId(), username, "!not-a-login", displayName, SimRole.TECHNICIAN);
            op.setSystem(true);
            return operators.save(op);
        });
    }

    public SimActor system() {
        return actor(ensure(SYSTEM_USERNAME, "System Monitoring"));
    }

    public SimActor automation() {
        return actor(ensure(AUTOMATION_USERNAME, AUTOMATION_NAME));
    }

    public static SimActor actor(SimOperator op) {
        return new SimActor(op.getEnvironmentId(), op.getId(), op.getUsername(), op.getDisplayName(), op.getRole());
    }
}
