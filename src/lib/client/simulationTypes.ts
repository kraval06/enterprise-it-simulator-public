import type { Difficulty, WorkloadSettings } from "@/lib/workload";

/** Shapes returned by /api/simulation (shared by the desktop dialogs and Service Desk). */
export interface SimulationSessionInfo {
  id: string;
  code: string;
  status: "CREATED" | "ACTIVE" | "PAUSED" | "ENDED";
  difficulty: Difficulty;
  startedAt: string;
  startedByName: string;
  nextArrivalAt: string | null;
  pausedAt: string | null;
}

export interface SimulationStatus {
  session: SimulationSessionInfo | null;
  workload: WorkloadSettings | null;
  config: Record<Difficulty, WorkloadSettings>;
  stats: { total: number; actionable: number; resolved: number };
}
