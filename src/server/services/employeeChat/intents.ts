/**
 * What a technician's message asks for. Rule-based and multi-intent: every clause is
 * checked, so "When did it start and what does the error say?" yields both questions,
 * in the order they were asked.
 */
export type Intent =
  | "greeting"
  | "thanks"
  | "ask_error"
  | "ask_when"
  | "ask_device"
  | "ask_app"
  | "ask_retry"
  | "ask_working"
  | "fix_claim"
  | "ask_restart"
  | "ask_signin"
  | "ask_access"
  | "ask_print"
  | "ask_network"
  | "ask_others"
  | "ask_location"
  | "ask_contact"
  | "ask_remote"
  | "ask_close"
  | "ask_admin_info"
  | "run_command"
  | "change_password"
  | "ask_details"
  | "ask_justification";

const PATTERNS: [Intent, RegExp][] = [
  ["run_command", /\b(ipconfig|run (the )?(command|cmd|powershell)|open (a )?(command prompt|cmd|powershell)|whoami|hostname command)\b/],
  ["change_password", /\b(temporary password|temp password|set (a )?new password|change (your |the )?password|new password)\b/],
  ["ask_restart", /\b(restart|reboot|turn (it |your \w+ )?off and (back )?on|power ?cycle|shut ?down)\b/],
  ["fix_claim", /\b(i('ve| have| just)? (unlocked|reset|re-?set|installed|fixed|enabled|re-?enabled|added|granted|restarted|deployed|updated|rolled back|changed|removed|repaired|rotated|assigned|joined|unblocked|cleared|turned)|(should|ought to) (be |now )?(work|fixed|good|sorted|resolved|back)|(it'?s|you'?re|everything'?s) (all )?(set|sorted|done|fixed)|all set|that should do it|been (fixed|resolved|unlocked|reset|installed|granted))\b/],
  ["ask_retry", /\b(try (again|it|now|opening|to|signing|logging|printing|launching|accessing|connecting|reconnecting)|try that|give it (a|another) (try|go|shot)|re-?try|test it|can you (check|test|see if)|could you (check|test|see if)|have a go|one more time|(can|could|would) you (open|access|use|get into|reach|load|launch|start|sign into|log into) (it|that|them|the|your|outlook|teams)|(how|what) about now|and now|(send|print) (a |another )?test( page)?|print (it|something|a page|that) (again|now)?)\b/],
  ["ask_working", /\b((is|does|did) (it|that|everything|this) (work|working|fixed|better|ok|okay|still)|working (now|again)|any (better|luck|change)|still (happening|broken|seeing|getting|having|not|the same)|is it (sorted|resolved|fixed)|fixed (now|for you)|resolve[ds]? (it|the issue|your issue))\b/],
  ["ask_error", /\b(error|message|what (exactly )?(does|did|do) (it|the screen|you) (exactly )?(say|show|see)|on (the |your )?screen|what (exactly )?happens|exact (wording|text)|screenshot|pop-?up|dialog|warning)\b/],
  ["ask_when", /\b(when did|when (do|does|will|would) (they|he|she|you|it) (start|need|begin|have to)|start date|first day|by when|deadline|how soon|how long|since when|when (was|were|has|have)|first (notice|start|happen)|start(ed)? (happening|doing|showing)|begin|began|last (worked|time it worked))\b/],
  ["ask_device", /\b((what|which) (computer|device|laptop|pc|machine|desktop|workstation)|computer name|hostname|device name|asset tag|serial number|what are you (using|on))\b/],
  ["ask_app", /\b((what|which) (app|application|software|program|tool|version)|name of the (app|software|program)|what (do you|are you trying to) (need|open|install|use))\b/],
  ["ask_signin", /\b(sign(ed)? ?in|log(ged)? ?(in|on)|logon|locked|lock(ed)? out|password|credentials)\b/],
  ["ask_access", /\b(access|open the (folder|drive|share|files?)|shared drive|network drive|share\b|folder|\\\\[a-z0-9]|mapped drive|permission)/],
  ["ask_print", /\bprint(er|ing|s)?\b/],
  ["ask_network", /\b(internet|wi-?fi|network|connect(ed|ion|ivity)?|website|web ?site|online|offline|vpn|ethernet|cable)\b/],
  ["ask_others", /\b(anyone else|any(one|body) (around|near)|others?|colleagues|co-?workers|team ?mates|just you|only you|whole (team|office|floor)|everyone)\b/],
  ["ask_location", /\b(where are you|which (office|floor|building|site|station)|your (location|desk)|where('s| is) (your|the) (desk|office))\b/],
  ["ask_contact", /\b(phone|extension|call you|best number|reach you|number to call)\b/],
  ["ask_remote", /\b(remote (in|into|session|access|control|on)|connect (in )?to your (computer|pc|laptop|machine)|quick assist|screen ?share|take control|available (now|for)|good time)\b/],
  ["ask_close", /\b((ok|okay|alright|fine) (to|if (i|we)) close|can (i|we) close|close (this|the|your) (ticket|request|incident|out)|mark (this|it) (as )?(resolved|closed)|anything else (i|we) can)\b/],
  ["ask_admin_info", /\b(security group|ad group|groups? (are you|you('re| are)) in|group membership|intune|enrolled|enrol?ment|compliance (status|policy)|ip address|dns|gateway|subnet|mac address|distinguished name|\bou\b|organizational unit|event (log|viewer)|error code|kb\d{6,}|registry|gpo|group policy)\b/],
  ["ask_details", /\b(describe|tell me (more|what)|more (detail|details|info|information)|explain|walk me through|what exactly)\b/],
  ["ask_justification", /\b(why do you need|business (reason|justification|need)|approv(al|ed|e)|who approved|manager|license|cost cent(er|re))\b/],
  ["thanks", /\b(thanks|thank you|cheers|appreciate)\b/],
  ["greeting", /^(hi|hello|hey|good (morning|afternoon|evening)|greetings)\b/],
];

/** Words a nontechnical employee won't follow. */
export const JARGON = /\b(dns|ipconfig|gpupdate|flushdns|cmd|powershell|registry|regedit|cache|credential manager|spooler|driver|device manager|adapter|ip address|subnet|gateway|bitlocker|intune|entra|active directory|ad account|group policy|sfc|dism|vpn client|ntfs|unc path|kerberos|token|certificate)\b/i;

/** All intents in the message, in the order they first appear. */
export function detectIntents(message: string): Intent[] {
  const text = message.toLowerCase();
  const clauses = text.split(/(?<=[?.!])\s+|\n+|;\s*/).map((c) => c.trim()).filter(Boolean);
  const found: Intent[] = [];
  for (const clause of clauses) {
    // Within a clause, keep the order the questions were asked in.
    const hits: [number, Intent][] = [];
    for (const [intent, re] of PATTERNS) {
      const m = re.exec(clause);
      if (m) hits.push([m.index, intent]);
    }
    for (const [, intent] of hits.sort((a, b) => a[0] - b[0])) if (!found.includes(intent)) found.push(intent);
  }
  // Specific intents make the generic ones redundant.
  const drop = new Set<Intent>();
  if (found.includes("run_command")) drop.add("ask_network").add("ask_admin_info");
  if (found.includes("change_password")) drop.add("ask_signin");
  if (found.includes("ask_restart")) drop.add("ask_retry");
  if (found.includes("fix_claim") || found.includes("ask_retry")) drop.add("ask_working");
  if (found.includes("ask_error") && found.includes("ask_details")) drop.add("ask_details");
  if (found.some((i) => i !== "greeting" && i !== "thanks")) drop.add("thanks");
  return found.filter((i) => !drop.has(i));
}

export function usesJargon(message: string) {
  return JARGON.test(message);
}

export function isQuestionLike(message: string) {
  return /\?|\b(can|could|would|will|do|does|did|is|are|have|has|please|let me know)\b/i.test(message);
}
