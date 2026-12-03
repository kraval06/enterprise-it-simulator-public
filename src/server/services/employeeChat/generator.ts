import { buildSituation, type Situation } from "./situation";
import { ruleBasedFollowUp, ruleBasedReply, type GeneratedReply } from "./ruleEngine";
import { workstationNamePattern } from "@/lib/org";

/**
 * The seam for reply generation. The ticketing side (employeeConversationService) only
 * talks to a ReplyGenerator, so a language-model generator can be added later without
 * touching scheduling, persistence or status handling. Requirements for any generator:
 *   - it receives only the Situation (fictional simulator data, built from live state);
 *   - its output is checked by validateReply() against that Situation, and a reply that
 *     names devices/apps the Situation doesn't contain, or asks for an action other than
 *     restarting the employee's own device, is discarded in favour of the rule-based one;
 *   - it never changes state itself — actions are performed by the caller through the
 *     same services the consoles use, so a conversation can't "fix" a backend fault.
 * Only the built-in rule-based generator exists today; it needs no network or API key.
 * An AI generator would run server-side only (keys never reach the browser) and fall
 * back to the rule-based generator on any error or timeout.
 */
export interface ReplyGenerator {
  name: string;
  reply(situation: Situation): Promise<GeneratedReply>;
  followUp(situation: Situation, reason: "after_restart"): Promise<GeneratedReply>;
}

export const ruleBasedGenerator: ReplyGenerator = {
  name: "rules",
  reply: async (s) => ruleBasedReply(s),
  followUp: async (s, reason) => ruleBasedFollowUp(s, reason),
};

const GENERATORS: Record<string, ReplyGenerator> = { rules: ruleBasedGenerator };

/** MRTA_EMPLOYEE_CHAT_ENGINE selects the generator; unknown values fall back to "rules". */
export function activeGenerator(): ReplyGenerator {
  return GENERATORS[process.env.MRTA_EMPLOYEE_CHAT_ENGINE?.trim() || "rules"] ?? ruleBasedGenerator;
}

/** Checks a reply against the facts; returns the problems found (empty = OK). */
export function validateReply(reply: GeneratedReply, s: Situation): string[] {
  const problems: string[] = [];
  const knownHosts = new Set([s.device?.hostname, ...s.otherDeviceHostnames].filter(Boolean).map((h) => h!.toUpperCase()));
  for (const host of reply.text.match(workstationNamePattern()) ?? []) {
    if (!knownHosts.has(host.toUpperCase())) problems.push(`mentions unknown device ${host}`);
  }
  for (const a of reply.actions) {
    if (a.type !== "restart_device" || a.deviceId !== s.device?.id) problems.push(`unsupported action ${JSON.stringify(a)}`);
  }
  if (!reply.text.trim()) problems.push("empty reply");
  return problems;
}

/** Generates and validates a reply; any invalid or failed generator output falls back to the rules. */
export async function generateEmployeeReply(ticketId: string, kind: "ANSWER" | "FOLLOW_UP", reason: "after_restart" = "after_restart"): Promise<{ reply: GeneratedReply; situation: Situation; generator: string }> {
  const situation = await buildSituation(ticketId);
  const gen = activeGenerator();
  const run = (g: ReplyGenerator) => (kind === "ANSWER" ? g.reply(situation) : g.followUp(situation, reason));
  try {
    const reply = await run(gen);
    if (!validateReply(reply, situation).length) return { reply, situation, generator: gen.name };
  } catch {
    // fall through to the rules
  }
  return { reply: await run(ruleBasedGenerator), situation, generator: ruleBasedGenerator.name };
}
