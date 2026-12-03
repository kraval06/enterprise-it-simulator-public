package io.mrta.simulator.scenarios;

/** One ticket type: catalog metadata plus its Java {@code create}. Returns null when nothing is eligible right now. */
public record ScenarioDef(String id, String title, String category, String tier, double weight, boolean internal, Creator creator) {

    @FunctionalInterface
    public interface Creator {
        BuiltScenario create(ScenarioContext ctx);
    }

    public BuiltScenario create(ScenarioContext ctx) {
        return creator.create(ctx);
    }
}
