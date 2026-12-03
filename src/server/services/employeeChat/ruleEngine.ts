import { detectIntents, isQuestionLike, usesJargon, type Intent } from "./intents";
import { pick } from "./persona";
import type { Observation, Situation } from "./situation";

/**
 * The free, rule-based reply engine. It answers each question in the technician's
 * message from the Situation (live state), in the employee's own style. It never states
 * anything the database doesn't support and never claims a fix the state doesn't show.
 */

export type EmployeeAction = { type: "restart_device"; deviceId: string };

export interface GeneratedReply {
  text: string;
  /** Things the employee does in the simulated world (performed by the caller through the real services). */
  actions: EmployeeAction[];
  /** A later message to send after an action finishes (e.g. "it's back up"). */
  followUp?: { reason: "after_restart"; deviceId: string };
  intents: Intent[];
}

const cap = (s: string) => (s ? s[0].toUpperCase() + s.slice(1) : s);
// Ends a sentence once — `…logged on to."` is already ended, so no extra period.
const end = (s: string) => (/[.!?…]["”')]?$/.test(s.trim()) ? s.trim() : `${s.trim()}.`);

function failing(s: Situation): Observation | undefined {
  return s.observations.find((o) => o.observable && !o.fixed) ?? s.observations.find((o) => !o.fixed);
}

/** Messages the technician has sent since the employee last wrote. */
export function pendingTechnicianText(s: Situation): string {
  const out: string[] = [];
  for (let i = s.conversation.length - 1; i >= 0; i--) {
    const line = s.conversation[i];
    if (line.author === "EMPLOYEE") break;
    if (line.author === "TECHNICIAN") out.unshift(line.body);
  }
  return out.join("\n");
}

function previousEmployeeLines(s: Situation) {
  return s.conversation.filter((l) => l.author === "EMPLOYEE").map((l) => l.body);
}

interface Turn {
  s: Situation;
  seed: string;
  avoid: string[];
  /** Lines already in this reply (so we don't say thank you three times). */
  sofar: string[];
}

const thanked = (t: Turn) => t.sofar.some((l) => /thank/i.test(l));

function statusNow(t: Turn): string {
  const { s, seed, avoid } = t;
  const p = s.persona;
  const f = failing(s);
  if (!s.observations.length) {
    return pick(seed + "manual", ["I can't really tell whether anything has changed from my side yet.", "Nothing looks different to me so far.", "As far as I can see it's the same as before."], avoid);
  }
  // An outage they've been told about: they know it's bigger than them, and say so.
  if (!s.fixed && s.incident && ["IDENTIFIED", "MITIGATING"].includes(s.incident.status) && s.incident.announced) {
    return pick(seed + "outage", [`I saw the update about ${s.incident.number}, so I'm guessing it's that, but ${end(f?.now ?? "it still isn't working")}`, `Still the same here. Is this part of ${s.incident.number}? ${cap(f?.now ?? "it still isn't working")}.`], avoid);
  }
  if (s.fixed) {
    const lines = s.observations.filter((o) => o.observable).map((o) => o.fixedLine);
    if (!lines.length) return s.observations[0].fixedLine;
    if (thanked(t)) return lines.join(" ");
    const thanks = {
      detailed: ["Thank you — that's a big help.", "Thanks so much for sorting that out."],
      brief: ["Thanks.", "Cheers."],
      nontechnical: ["Thank you so much!", "Oh good, thank you!"],
      frustrated: ["Finally — thank you.", "Good, thanks. Hopefully it stays that way."],
      cooperative: ["Thanks for walking me through it.", "Thank you!"],
    }[p.style];
    return `${lines.join(" ")} ${pick(seed + "thx", thanks, avoid)}`;
  }
  if (!f) return "I'm not sure anything has changed.";
  if (!f.observable) return `${cap(end(f.now))} I don't really know how to tell whether it's fixed from my end.`;
  const done = s.observations.filter((o) => o.fixed && o.observable);
  if (done.length) return `${done.map((o) => o.fixedLine).join(" ")} But ${end(f.now)}`;
  const err = f.error;
  // With a visible error, quote it rather than re-describing the whole situation.
  const options = err
    ? {
        detailed: [`I just ${f.retryAction} to be sure — it still says "${err}"`, `I ${f.retryAction} a moment ago and got the same message: "${err}"`],
        brief: [`Still "${err}"`, `Same — "${err}"`],
        nontechnical: [`I ${f.retryAction} like you said, but it still says "${err}"`, `I tried again and it's the same "${err}" message, sorry.`],
        frustrated: [s.reopenCount > 0 ? `This is exactly what happened last time — "${err}" again` : `Still no luck — "${err}" again`, `Same thing, "${err}". This is really slowing me down.`],
        cooperative: [`OK, I ${f.retryAction} just now — it still says "${err}"`, `I ${f.retryAction} and it's still showing "${err}"`],
      }[p.style]
    : {
        detailed: [`I just ${f.retryAction} to be sure — ${f.now}`, `I ${f.retryAction} a moment ago, and ${f.now}`],
        brief: [`Still broken — ${f.now}`, `Same thing — ${f.now}`],
        nontechnical: [`I ${f.retryAction} like you said, but ${f.now}`, `I tried again and ${f.now}`],
        frustrated: [`Still no luck — ${f.now}`, s.reopenCount > 0 ? `This is exactly what happened last time — ${f.now}` : `Still the same, unfortunately — ${f.now}`],
        cooperative: [`OK, I ${f.retryAction} — ${f.now}`, `I ${f.retryAction} just now, and ${f.now}`],
      }[p.style];
  return end(pick(seed + "lead", options, avoid));
}

function answer(intent: Intent, t: Turn): string | null {
  const { s, seed, avoid } = t;
  const p = s.persona;
  const f = failing(s);
  const dev = s.device;
  switch (intent) {
    case "ask_error": {
      if (s.fixed && s.observations.length) return pick(seed + "noerr", ["There's no error anymore — it's working.", "No error now, it goes straight through."], avoid);
      const err = f?.error;
      if (!err) return f ? `There isn't an actual error message — ${end(f.now)}` : "I haven't seen an error message, no.";
      return {
        detailed: `The exact message is: "${err}"`,
        brief: `It says "${err}"`,
        nontechnical: `It says something like "${err}" — I'm not sure what that means.`,
        frustrated: `Same message as always: "${err}"`,
        cooperative: `I copied it word for word: "${err}"`,
      }[p.style];
    }
    case "ask_when": {
      if (s.scenarioId === "new_hire_onboarding") {
        const start = s.originalReport?.match(/starts ([^.?!]+)/)?.[1];
        return start ? `They start ${start}.` : "Their start date is in my first message.";
      }
      if (s.type === "REQ") return `I put the request in ${s.startedPhrase} — I need it as soon as you can manage.`;
      const when = s.startedPhrase;
      return {
        detailed: `It started ${when}. It was fine before that.`,
        brief: `Since ${when}.`,
        nontechnical: `I think it was ${when}? It was working before.`,
        frustrated: `Since ${when}, and I've lost a lot of time over it.`,
        cooperative: `It started ${when}.`,
      }[p.style];
    }
    case "ask_device": {
      if (!dev) return "I don't think I have a work computer assigned to me right now.";
      const model = dev.model ? `${dev.model} ` : "";
      const others = s.otherDeviceHostnames.length ? ` I also have ${s.otherDeviceHostnames.join(", ")}, but that one's fine.` : "";
      return (p.techSavvy
        ? `It's my ${model}${dev.kind}, ${dev.hostname}.`
        : `It's the ${model}${dev.kind} IT gave me — the sticker on it says ${dev.hostname}.`) + others;
    }
    case "ask_app": {
      if (s.app) return s.scenarioId?.startsWith("software") ? `It's ${s.app}.` : `It's ${s.app}.`;
      if (f) return `It's not one particular program — ${end(f.now)}`;
      return "It's not about a particular program.";
    }
    case "ask_retry":
    case "ask_working":
    case "fix_claim":
      return statusNow(t);
    case "ask_restart": {
      if (!dev) return "Restart what exactly — I'm not on a work computer at the moment.";
      return {
        detailed: `Sure — restarting ${dev.hostname} now. I'll message you once it's back up.`,
        brief: "Restarting now.",
        nontechnical: "OK, I'm restarting it now. I'll let you know when it comes back on.",
        frustrated: `Fine, restarting it again. I'll let you know.`,
        cooperative: "Restarting now — give me a couple of minutes.",
      }[p.style];
    }
    case "ask_signin": {
      if (s.signInError) return `When I type my password it says "${s.signInError}"`;
      if (s.cloudSignInError) return `Windows lets me in fine, but Outlook and Teams say "${s.cloudSignInError}"`;
      return "Signing in works fine — I'm logged in right now.";
    }
    case "ask_access": {
      const o = s.observations.find((x) => x.kind === "share_access");
      if (o) return cap(end(o.now));
      const net = s.observations.find((x) => x.kind === "device_online" || x.kind === "dns_correct");
      if (net && !net.fixed) return "No — none of the shared drives open at the moment.";
      return "The shared drives I normally use open fine.";
    }
    case "ask_print": {
      const o = s.observations.find((x) => x.kind === "printer_online" || ((x.kind === "service_running" || x.kind === "service_not_disabled") && /print/i.test(x.now)));
      if (o) return cap(end(o.now));
      return "Printing has been fine for me.";
    }
    case "ask_network": {
      const net = s.observations.find((x) => x.kind === "device_online" || x.kind === "dns_correct");
      if (net) return cap(end(net.now));
      if (dev && !dev.ethernet && !dev.wifi) return "Now that you mention it, it says No internet.";
      return "The internet's working fine.";
    }
    case "ask_others":
      if (s.affectsOthers) return `Yes — everyone near me at ${s.printer?.location ?? s.employee.officeLocation} has the same problem.`;
      if (s.scenarioId === "share_access_denied") return "Everyone else on my team can open it — it's just me.";
      return pick(seed + "others", ["As far as I know it's just me.", "I don't think so — nobody else has mentioned it.", "Just me, I think."], avoid);
    case "ask_location":
      return `I'm at ${s.employee.officeLocation}.`;
    case "ask_contact":
      return `You can call me on extension ${s.employee.phoneExtension}.`;
    case "ask_remote":
      if (dev && !dev.online) return "That's fine with me, but I don't think my computer is even online right now.";
      return pick(seed + "remote", ["Yes, go ahead and connect whenever you're ready.", "Sure, that's fine — I'll leave it alone while you're on.", "Yes, I'm at my desk now."], avoid);
    case "ask_close":
      if (!s.observations.length) return "Yes, that's fine — thanks.";
      if (s.fixed) return thanked(t) ? pick(seed + "close", ["Yes, you can close it.", "Yes, go ahead and close it."], avoid) : pick(seed + "close", ["Yes, you can close it — thanks for your help!", "Yes, all good. Thanks!"], avoid);
      if (!s.observable) return "I think so — nothing seems wrong on my end.";
      return `Please don't close it yet — ${end(f?.now ?? "it's still not working")}`;
    case "ask_admin_info":
      return p.techSavvy
        ? pick(seed + "admin", ["I don't have a way to see that from my account, sorry.", "That's not something I can see on my end — you'd know better than me."], avoid)
        : pick(seed + "admin", ["I'm not sure what that is or where I'd find it, sorry.", "I don't know how to check that — I just use the computer!"], avoid);
    case "run_command": {
      if (!(p.techSavvy || p.style === "cooperative")) return "I'm not really sure how to do that — where do I type it? I've never used the command window.";
      if (!dev) return "I'm not at a work computer right now.";
      if (!dev.ethernet && !dev.wifi) return `I ran ipconfig — both Ethernet and Wi-Fi say "Media disconnected".`;
      return `I ran ipconfig: IPv4 Address ${dev.ipAddress ?? "(none shown)"}, and the DNS servers are ${dev.dnsServers.split(",").join(" and ")}.`;
    }
    case "change_password": {
      const pw = s.observations.find((x) => x.kind === "password_reset");
      if (!pw) return "My password is working fine, so I don't think I need to change it.";
      if (pw.fixed) return "That worked — it made me choose a new password and I'm signed in.";
      return `I tried, but ${pw.error ? `it still says "${pw.error}"` : "nothing's changed yet"}.`;
    }
    case "ask_details": {
      if (!f) return s.fixed ? "Honestly it's all working now." : "Not much more to add, really — it's what I wrote in my first message.";
      const extra = { detailed: " It happens every time, not just now and then.", brief: "", nontechnical: " I haven't changed anything, as far as I know.", frustrated: " It's every single time.", cooperative: " Happy to try anything you suggest." }[p.style];
      return `${cap(end(f.now))}${extra}`;
    }
    case "ask_justification":
      if (s.app || s.share) {
        const what = s.app ?? s.share!.uncPath;
        return `${s.employee.manager ? `${s.employee.manager} approved it` : "My manager approved it"} — I need ${what} for my work (I'm the ${s.employee.jobTitle}).`;
      }
      return s.employee.manager ? `My manager is ${s.employee.manager}, if you need to check with them.` : "I'm not sure who'd need to approve that.";
    case "thanks":
      return pick(seed + "thanks", ["Thanks!", "Thank you.", "Appreciate it."], avoid);
    case "greeting":
      return null;
  }
}

function clarification({ s, seed, avoid }: Turn): string {
  const options = {
    detailed: ["Sorry, I'm not quite following — what would you like me to try or check?", "I'm not sure I understand. Could you tell me exactly what you need me to do?"],
    brief: ["Sorry, not sure what you mean?", "What do you need me to do?"],
    nontechnical: ["Sorry, I'm not very technical — could you explain what you'd like me to do?", "I'm not sure what you mean. Is there something you want me to click on?"],
    frustrated: ["I'm not sure what you're asking. What do you need from me?", "Sorry, what do you mean? I just need this working."],
    cooperative: ["Happy to help, but I'm not sure what you mean — what should I do?", "Could you clarify what you'd like me to check?"],
  }[s.persona.style];
  return pick(seed + "clarify", options, avoid);
}

/** Builds a reply to everything the technician has said since the employee last wrote. */
export function ruleBasedReply(s: Situation): GeneratedReply {
  const text = pendingTechnicianText(s);
  const avoid = previousEmployeeLines(s);
  const seed = `${s.ticketId}:${s.conversation.length}`;
  const parts: string[] = [];
  const t: Turn = { s, seed, avoid, sofar: parts };
  let intents = detectIntents(text);
  const p = s.persona;
  const actions: EmployeeAction[] = [];
  let followUp: GeneratedReply["followUp"];

  const substantive = intents.filter((i) => i !== "greeting" && i !== "thanks");
  if (!substantive.length && !intents.includes("thanks")) {
    if (intents.includes("greeting") && !isQuestionLike(text)) {
      intents = ["greeting", "ask_working"]; // a bare hello gets a status update
    } else {
      parts.push(clarification(t));
    }
  }

  const confused = p.style === "nontechnical" && usesJargon(text) && !intents.includes("run_command");
  if (confused && substantive.length) parts.push(pick(seed + "jargon", ["I'm not sure I followed all of that, but here's what I can tell you.", "Some of that went over my head, sorry!"], avoid));

  // Answer each question once, in the order asked; brief people keep it short.
  const seen = new Set<string>();
  for (const intent of intents) {
    const line = answer(intent, t);
    if (!line || seen.has(line)) continue;
    seen.add(line);
    parts.push(end(line));
    if (intent === "ask_restart" && s.device) {
      actions.push({ type: "restart_device", deviceId: s.device.id });
      followUp = { reason: "after_restart", deviceId: s.device.id };
    }
  }

  const greeting = intents.includes("greeting") && p.style !== "brief" ? `${pick(seed + "hi", ["Hi!", "Hello!", "Hi there!"], avoid)} ` : "";
  const body = parts.join(p.style === "brief" ? " " : p.style === "detailed" ? "\n\n" : " ");
  const signOff = p.signOff && p.style !== "brief" && parts.length > 1 && !(thanked(t) && /thank/i.test(p.signOff)) ? `\n\n${p.signOff}` : "";
  return { text: `${greeting}${body}${signOff}`.trim(), actions, followUp, intents };
}

/** The message after an action finishes — e.g. the computer has come back from a restart. */
export function ruleBasedFollowUp(s: Situation, reason: "after_restart"): GeneratedReply {
  const seed = `${s.ticketId}:${s.conversation.length}:follow`;
  const avoid = previousEmployeeLines(s);
  const back = s.device?.online ? pick(seed + "back", ["OK, it's back up.", "It's restarted.", "Back on now."], avoid) : "It restarted, but it still says there's no internet.";
  const now = s.device?.online || !s.observations.some((o) => o.kind === "device_online") ? statusNow({ s, seed, avoid, sofar: [] }) : "";
  return { text: [back, now].filter(Boolean).join(" "), actions: [], intents: [reason === "after_restart" ? "ask_restart" : "ask_working"] };
}
