package io.mrta.simulator.scenarios;

/** What a scenario says about its ticket (legacy ScenarioTicket). Null device/asset/monitoringNote = not set. */
public record ScenarioTicket(String type, String shortDescription, String description, String category, String subcategory, String priority, String impact,
        String urgency, String requestingEmployeeId, String affectedDeviceId, String affectedAssetId, String source, String employeeVoiceComment,
        String monitoringNote, String resolutionCheck) {

    /** Priority, impact and urgency (escalated for VIPs). */
    public record Level(String priority, String impact, String urgency) {
    }

    public static ScenarioTicket of(String type, String shortDescription, String description, String category, String subcategory, Level p, String requester,
            String device, String asset, String source, String voice, String monitoring, String check) {
        return new ScenarioTicket(type, shortDescription, description, category, subcategory, p.priority(), p.impact(), p.urgency(), requester, device, asset, source,
                voice, monitoring, check);
    }
}
