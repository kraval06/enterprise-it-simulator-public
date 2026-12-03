import type { ScenarioDefinition, ScenarioGuide, ScenarioView } from "@/server/scenarios/types";

export const SECONDARY_ID = "secondary_admin_error";

/**
 * Tickets the mistake engine raises when an admin change really hurt someone. Each one's
 * guide and employee view are stored with it, since they name the exact change.
 */
export const SECONDARY_SCENARIOS: ScenarioDefinition[] = [
  {
    id: SECONDARY_ID,
    title: "Problem caused by an earlier admin change",
    category: "Account Management",
    tier: "INTERMEDIATE",
    multiStep: false,
    quick: true,
    weight: 0,
    consoles: ["Audit Log"],
    rootCause: "A recent administrative change affected this person.",
    resolutionPaths: ["Find the change in the audit log and put it back the way it was"],
    guide: (data) => JSON.parse(data.guideJson) as ScenarioGuide,
    view: (data) => JSON.parse(data.viewJson) as ScenarioView,
    create: async () => null,
  },
];
