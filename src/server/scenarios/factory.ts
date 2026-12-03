import { escalate, pickDevice, pickEmployee, SOURCES, audit } from "@/server/scenarios/helpers";
import { applyIssue } from "@/server/services/deviceIssueService";
import { ISSUE_KINDS, opFor } from "@/lib/deviceIssues";
import type { Device, Employee } from "@prisma/client";
import type { Priority, ScenarioContext, ScenarioDefinition, ScenarioGuide, ScenarioView } from "@/server/scenarios/types";
import type { ScenarioTier } from "@/lib/workload";
import { org, srv } from "@/lib/org";

/**
 * Compact way to define a scenario: who it can happen to, the fault it applies, what the
 * employee says, how to diagnose and fix it, and what the employee sees. Text may use
 * {name}, {first}, {host} and any key in the fault's data; the values come from the rows
 * the scenario picked, so hints always name the real user and computer.
 */
export const TOOL = {
  aduc: { appId: "active-directory", name: "Active Directory Users and Computers" },
  rdp: { appId: "remote-desktop", name: "Remote Desktop Connection" },
  intune: { appId: "intune", name: "Microsoft Intune Admin Center" },
  entra: { appId: "entra-id", name: "Microsoft Entra Admin Center" },
  assets: { appId: "asset-management", name: "IT Asset Management" },
  printers: { appId: "printer-management", name: "Printer Management" },
  powershell: { appId: "powershell", name: "Windows PowerShell" },
  network: { appId: "network-admin", name: "Network Administration" },
  monitor: { appId: "network-monitor", name: "Network Monitoring" },
  files: { appId: "file-server-manager", name: "File Server Manager" },
  desk: { appId: "service-desk", name: "Service Desk" },
} as const;

export type GuideSpec = Omit<ScenarioGuide, "tool" | "affected" | "rootCause" | "powershell"> & { tool: keyof typeof TOOL; powershell?: string[]; affected?: { label: string; value: string }[] };

export interface FaultResult {
  check: string;
  data?: Record<string, string>;
  device?: Device;
}

export interface Target {
  employee: Employee;
  device: Device;
}

interface BaseSpec {
  id: string;
  title: string;
  category: string;
  subcategory: string;
  tier: ScenarioTier;
  weight?: number;
  quick?: boolean;
  multiStep?: boolean;
  symptom?: string;
  consoles: string[];
  rootCause: string;
  paths: string[];
  type?: "INC" | "REQ";
  priority?: Priority;
  impact?: string;
  urgency?: string;
  short: string;
  description: string;
  voice: string[];
  monitoring?: string;
  guide: GuideSpec;
  view: ScenarioView;
  affectedAsset?: boolean;
}

export interface DeviceSpec extends BaseSpec {
  on?: "device" | "laptop" | "desktop";
  where?: Record<string, unknown>;
  fault: (ctx: ScenarioContext, target: Target) => Promise<FaultResult | null>;
}

export interface EmployeeSpec extends BaseSpec {
  on: "employee";
  where?: Record<string, unknown>;
  fault: (ctx: ScenarioContext, employee: Employee) => Promise<FaultResult | null>;
}

/**
 * Placeholders: {key} from the ticket's data, plus organization tokens that always resolve
 * to the current identity: {org:shortName|name|adDomain|emailDomain|prefix} and {srv:FS01}.
 */
export function fill(text: string, data: Record<string, string>) {
  return text.replace(/\{(\w+)(?::([\w-]+))?\}/g, (m, k: string, arg: string | undefined) => {
    if (arg === undefined) return data[k] ?? m;
    const o = org();
    if (k === "srv") return srv(arg, o);
    if (k === "org") return arg === "prefix" ? o.hostnamePrefix : arg in o && typeof o[arg as keyof typeof o] === "string" ? (o[arg as keyof typeof o] as string) : m;
    return m;
  });
}

function buildGuide(spec: BaseSpec) {
  return (data: Record<string, string>): ScenarioGuide => {
    const f = (t: string) => fill(t, data);
    const g = spec.guide;
    return {
      direction: f(g.direction),
      rootCause: f(spec.rootCause),
      affected: [
        { label: "Requester", value: `${data.name} (${data.username})` },
        ...(data.host ? [{ label: "Computer", value: data.host }] : []),
        ...(g.affected ?? []).map((a) => ({ label: a.label, value: f(a.value) })),
      ],
      tool: TOOL[g.tool],
      diagnosis: g.diagnosis.map(f),
      fix: g.fix.map(f),
      powershell: (g.powershell ?? []).map(f),
      verify: g.verify.map(f),
      kbTitle: g.kbTitle,
      note: g.note ? f(g.note) : undefined,
    };
  };
}

function buildView(spec: BaseSpec) {
  return (data: Record<string, string>): ScenarioView => ({
    now: fill(spec.view.now, data),
    fixedLine: fill(spec.view.fixedLine, data),
    retryAction: fill(spec.view.retryAction, data),
    error: spec.view.error ? fill(spec.view.error, data) : null,
    app: spec.view.app ?? null,
  });
}

/**
 * The scenario chooses its own requester and computer (and whatever else it needs), e.g.
 * someone whose shared drive works right now. The fault then applies to exactly that.
 */
export interface PickedSpec<T extends Target = Target> extends BaseSpec {
  on: "picked";
  pick: (ctx: ScenarioContext) => Promise<T | null>;
  fault: (ctx: ScenarioContext, target: T) => Promise<FaultResult | null>;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function scenario(spec: DeviceSpec | EmployeeSpec | PickedSpec<any>): ScenarioDefinition {
  return {
    id: spec.id,
    title: spec.title,
    category: spec.category,
    tier: spec.tier,
    multiStep: spec.multiStep ?? false,
    quick: spec.quick ?? spec.tier === "BASIC",
    weight: spec.weight ?? 3,
    symptom: spec.symptom,
    consoles: spec.consoles,
    rootCause: spec.rootCause,
    resolutionPaths: spec.paths,
    summary: { short: spec.short, description: spec.description, subcategory: spec.subcategory },
    guide: buildGuide(spec),
    view: buildView(spec),
    async create(ctx) {
      let employee: Employee;
      let device: Device | null = null;
      let fault: FaultResult | null;
      if (spec.on === "picked") {
        const picked = await spec.pick(ctx);
        if (!picked) return null;
        employee = picked.employee;
        device = picked.device;
        fault = await spec.fault(ctx, picked);
      } else if (spec.on === "employee") {
        // Every active employee can raise a ticket, IT staff included; only the technician
        // working the session is excluded (excludedRequesterIds, applied through ctx.busy).
        const picked = await pickEmployee(ctx, { adEnabled: true, ...spec.where });
        if (!picked) return null;
        employee = picked;
        fault = await spec.fault(ctx, picked);
        device = fault?.device ?? null;
      } else {
        const type = spec.on === "laptop" ? { deviceType: "WINDOWS_LAPTOP" } : spec.on === "desktop" ? { deviceType: "WINDOWS_DESKTOP" } : {};
        const picked = await pickDevice(ctx, { ...type, ...spec.where });
        if (!picked) return null;
        employee = picked.employee;
        device = picked.device;
        fault = await spec.fault(ctx, picked);
      }
      if (!fault) return null;
      const data: Record<string, string> = { employeeId: employee.id, name: employee.displayName, first: employee.firstName, username: employee.username, ...(device ? { deviceId: device.id, host: device.hostname } : {}), ...fault.data };
      const f = (t: string) => fill(t, data);
      await audit(ctx, "SIMULATED_FAULT", device ? "Device" : "Employee", device?.id ?? employee.id, `${spec.id}: ${f(spec.short)}`);
      const asset = spec.affectedAsset && device ? await ctx.tx.asset.findFirst({ where: { deviceId: device.id }, select: { id: true } }) : null;
      return {
        data,
        ticket: {
          type: spec.type ?? "INC",
          shortDescription: f(spec.short),
          description: f(spec.description),
          category: spec.category,
          subcategory: spec.subcategory,
          ...escalate(employee, spec.priority ?? "P3", spec.impact ?? "Low", spec.urgency ?? "Medium"),
          requestingEmployeeId: employee.id,
          affectedDeviceId: device?.id,
          affectedAssetId: asset?.id,
          source: ctx.rng.pick(SOURCES),
          employeeVoiceComment: f(ctx.rng.pick(spec.voice)),
          monitoringNote: spec.monitoring ? f(spec.monitoring) : undefined,
          resolutionCheck: fault.check,
        },
      };
    },
  };
}

/** A software fault on a computer, cleared by one specific maintenance operation. */
export function issueScenario(spec: Omit<DeviceSpec, "fault" | "guide" | "rootCause" | "paths" | "consoles"> & { issue: string; rootCause: string; direction: string; note?: string; extraDiagnosis?: string[]; extraVerify?: string[] }): ScenarioDefinition {
  const def = ISSUE_KINDS[spec.issue];
  const op = opFor(def.op)!;
  const cmd = op.command?.source.replace(/^\^/, "").replace(/\\s\+/g, " ").replace(/\\b/g, "").replace(/\(\.exe\)\?/, ".exe").replace(/\\/g, "");
  return scenario({
    ...spec,
    consoles: ["Remote Desktop Connection"],
    paths: [`Remote Desktop > System Tools: ${op.label}`, ...(cmd ? [`In a PowerShell session on the computer: ${cmd}`] : [])],
    guide: {
      direction: spec.direction,
      tool: "rdp",
      diagnosis: [`Connect to {host} with Remote Desktop and open System Tools. Problems detected shows: "${def.symptom}".`, `Event Viewer has the evidence: ${def.source} event ${def.eventId}.`, ...(spec.extraDiagnosis ?? [])],
      fix: [`In System Tools, under ${op.group}, choose "${op.label}" and click Run.`],
      powershell: cmd ? [`Connect-Computer {host}`, cmd] : [],
      verify: [`Problems detected no longer lists it.`, ...(spec.extraVerify ?? [])],
      note: spec.note,
    },
    async fault(ctx, { device }) {
      await applyIssue(ctx.tx, device.id, spec.issue, ctx.now);
      return { check: `issue_cleared:${device.id}:${spec.issue}` };
    },
  });
}
