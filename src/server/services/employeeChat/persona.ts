/**
 * Communication styles for simulated requesters. A persona is derived deterministically
 * from the employee (same person, same voice every time) — no schema field needed.
 * Styles change wording and willingness to do technical steps, never the facts.
 */
export type ChatStyle = "detailed" | "brief" | "nontechnical" | "frustrated" | "cooperative";

export interface Persona {
  style: ChatStyle;
  /** Comfortable with technical steps (run ipconfig, read a dialog's details). */
  techSavvy: boolean;
  /** Multiplier on the configured reply delay (clamped back into the configured range). */
  speedFactor: number;
  signOff: string | null;
}

/** FNV-1a — a stable 32-bit hash for deterministic choices. */
export function hash(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

const STYLES: ChatStyle[] = ["detailed", "brief", "nontechnical", "frustrated", "cooperative"];
const SPEED: Record<ChatStyle, number> = { detailed: 1.25, brief: 0.7, nontechnical: 1.15, frustrated: 0.8, cooperative: 1 };

export function personaFor(employee: { id: string; firstName: string; jobTitle: string; department?: { name: string } | null }): Persona {
  const h = hash(employee.id);
  const technicalJob = employee.department?.name === "Information Technology" || /engineer|analyst|technician|developer|administrator|it /i.test(employee.jobTitle);
  // Technical staff aren't "nontechnical"; everyone else gets any of the five styles.
  const style = technicalJob ? (["detailed", "brief", "cooperative"] as const)[h % 3] : STYLES[h % STYLES.length];
  const signOffs: Record<ChatStyle, (string | null)[]> = {
    detailed: [`Thanks,\n${employee.firstName}`, `Best,\n${employee.firstName}`],
    brief: [null, null, "Thx"],
    nontechnical: [`Thank you!\n${employee.firstName}`, "Thanks so much!"],
    frustrated: [null, `${employee.firstName}`],
    cooperative: [`Thanks,\n${employee.firstName}`, "Thanks for your help!"],
  };
  const options = signOffs[style];
  return { style, techSavvy: technicalJob || style === "detailed", speedFactor: SPEED[style], signOff: options[(h >>> 8) % options.length] };
}

/** Deterministic variant pick, avoiding any variant already used in `avoid` (earlier messages). */
export function pick<T extends string>(seed: string, variants: T[], avoid: string[] = []): T {
  const fresh = variants.filter((v) => !avoid.some((a) => a.includes(v)));
  const pool = fresh.length ? fresh : variants;
  return pool[hash(seed) % pool.length];
}
