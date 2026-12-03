package io.mrta.simulator.scenarios;

/** The scenario can't produce a valid ticket right now: its transaction is rolled back and another is tried. */
public class ScenarioRejected extends RuntimeException {

    public ScenarioRejected(String message) {
        super(message);
    }
}
