package io.mrta.simulator.scenarios;

import java.util.Map;

/** A bean that implements some scenarios' {@code create}, by scenario id. */
public interface ScenarioSource {

    Map<String, ScenarioDef.Creator> creators();
}
