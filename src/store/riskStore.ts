import { create } from "zustand";

interface PendingRisk {
  title: string;
  warning: string;
  resolve: (ok: boolean) => void;
}

interface RiskStore {
  pending: PendingRisk | null;
  show: (p: PendingRisk) => void;
  clear: () => void;
}

export const useRiskStore = create<RiskStore>((set) => ({
  pending: null,
  show: (pending) => set({ pending }),
  clear: () => set({ pending: null }),
}));

/**
 * Confirmation before a high-risk change. Asks the server how risky the action is, so the
 * dialog follows the same table as the mistake engine. Low and medium risk go ahead.
 */
export async function confirmRisk(action: string, title: string, targetIds: string[] = []): Promise<boolean> {
  const res = await fetch("/api/risk", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action, targetIds }) }).catch(() => null);
  // No answer means no warning text, not permission to skip the question.
  const assessment = res?.ok ? await res.json() : { risk: "HIGH", warning: "This change takes effect immediately." };
  if (assessment.risk !== "HIGH") return true;
  return new Promise((resolve) => useRiskStore.getState().show({ title, warning: assessment.warning, resolve }));
}
