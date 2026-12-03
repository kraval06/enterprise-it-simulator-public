/**
 * Exports the legacy simulator's static catalogs (drivers, hardware, updates, issue kinds,
 * reference data, infrastructure, risk tables, workload defaults…) to JSON resources the
 * Spring backend loads, so the data has exactly one source until cutover.
 *
 *   npx tsx scripts/migration/export-catalogs.ts [--check]
 *
 * Organization-dependent values (perOrg / getters) are evaluated with a TOKEN organization:
 * every identity field is ⟦field⟧, so the output is a template that Java fills in from each
 * environment's organization (io.mrta.simulator.common.org.Catalogs). A lowercased token
 * (⟦hostnameprefix⟧) means the legacy code lowercased the value there. RegExps are written as
 * {"$regex": source, "flags": flags}.
 *
 * Output: backend/src/main/resources/legacy/catalogs.json (GENERATED — edit the TS sources).
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { setOrgCache, IDENTITY_FIELDS, DEFAULT_ORG, SERVER_ROLES, ADMIN_WORKSTATION_ROLE, MAX_HOSTNAME_LENGTH } from "../../src/lib/org";

const token = Object.fromEntries(IDENTITY_FIELDS.map((f) => [f, `⟦${f}⟧`]));
setOrgCache({ ...DEFAULT_ORG, ...token, revision: 987654, former: [] } as never);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const scenarioMeta = (s: any, internal: boolean) => ({
  id: s.id, title: s.title, category: s.category, tier: s.tier, multiStep: s.multiStep, quick: s.quick, weight: s.weight, consoles: s.consoles,
  rootCause: s.rootCause, symptom: s.symptom ?? null, resolutionPaths: s.resolutionPaths, summary: s.summary ?? null, internal,
});

// The factory scenarios' specs (text, targeting, guide/view templates) are data: capture each spec
// passed to scenario() by patching the compiled factory module as it loads. Fault/pick code is ported.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const Module = require("node:module");
const compile = Module.prototype._compile;
Module.prototype._compile = function (content: string, filename: string) {
  if (filename.endsWith("scenarios/factory.ts")) {
    const patched = content.replace(/function scenario\(spec\)\s*\{/, "function scenario(spec){(globalThis.__MRTA_SPECS??=[]).push(spec);");
    if (patched === content) throw new Error("export-catalogs: could not hook scenario() in factory.ts");
    content = patched;
  }
  if (filename.endsWith("scenarios/hardware.ts")) {
    const patched = content.replace(/function hw\(s\)\s*\{/, "function hw(s){(globalThis.__MRTA_HW??=[]).push(s);");
    if (patched === content) throw new Error("export-catalogs: could not hook hw() in hardware.ts");
    content = patched;
  }
  return compile.call(this, content, filename);
};

async function main() {
  const driver = await import("../../src/lib/driverCatalog");
  const hw = await import("../../src/lib/hardwareProfiles");
  const wu = await import("../../src/lib/windowsUpdates");
  const issues = await import("../../src/lib/deviceIssues");
  const entra = await import("../../src/lib/entraRoles");
  const remote = await import("../../src/lib/remoteApps");
  const remoteWm = await import("../../src/lib/remoteWindowManager");
  const defs = await import("../../src/server/scenarios/definitions");
  const incidents = await import("../../src/server/scenarios/incidents");
  const secondary = await import("../../src/server/scenarios/secondary");
  const risk = await import("../../src/lib/adminRisk");
  const workload = await import("../../src/lib/workload");
  const ref = await import("../../src/server/scenarios/referenceData");
  const infra = await import("../../src/lib/infrastructure");
  const topo = await import("../../src/lib/networkTopology");

  const uplinkNames = [...SERVER_ROLES.map((r) => `⟦hostnamePrefix⟧-${r}`), "PRINTSRV01", "DR-SITE-RTR01", "HQ-CORE-SW01", "HQ-EDGE-RTR01", "NorthYard-SW01", "SouthDepot-SW01", "HQ-FLOOR2-SW02", "HQ-AP-1F-01", "HQ-AP-2F-01", "CustomerService-AP-01"];
  const catalogs = {
    org: { default: DEFAULT_ORG, serverRoles: SERVER_ROLES, adminWorkstationRole: ADMIN_WORKSTATION_ROLE, maxHostnameLength: MAX_HOSTNAME_LENGTH },
    drivers: { catalog: driver.DRIVER_CATALOG, categories: driver.DEVICE_CATEGORIES, problemText: driver.PROBLEM_TEXT, usbStorageDevice: driver.USB_STORAGE_DEVICE },
    hardware: { componentLabel: hw.COMPONENT_LABEL, componentDeviceClass: hw.COMPONENT_DEVICE_CLASS, modelProfiles: hw.MODEL_PROFILES, spareParts: hw.SPARE_PARTS },
    windowsUpdates: { catalog: wu.UPDATE_CATALOG, baselineInstalled: wu.BASELINE_INSTALLED_KBS },
    deviceIssues: { kinds: issues.ISSUE_KINDS, maintenanceOps: issues.MAINTENANCE_OPS, registryProxyPath: issues.REGISTRY_PROXY_PATH },
    entraRoles: entra.ENTRA_ROLES,
    remoteApps: { softwareShortcuts: remote.SOFTWARE_SHORTCUTS, windowsShortcuts: remote.WINDOWS_SHORTCUTS, tools: remoteWm.REMOTE_APPS },
    adminRisk: { actionRisk: risk.ACTION_RISK, mistakePoints: risk.MISTAKE_POINTS, correctedFactor: risk.CORRECTED_FACTOR, maxMistakePenalty: risk.MAX_MISTAKE_PENALTY },
    workload: { difficulties: workload.DIFFICULTIES, actionableStatuses: workload.ACTIONABLE_STATUSES, defaults: workload.DEFAULT_WORKLOAD, labels: workload.DIFFICULTY_LABELS, limits: workload.WORKLOAD_LIMITS },
    reference: { softwareCatalog: ref.softwareCatalog(), fileShares: ref.FILE_SHARES, departmentDrivesGpo: ref.DEPARTMENT_DRIVES_GPO, enterpriseApps: ref.enterpriseApps(), denyGroup: ref.DENY_GROUP },
    infrastructure: { services: infra.infraServices(), certificates: infra.infraCertificates(), fixes: infra.INFRA_FIXES },
    // Scenario metadata (the static fields; create/guide/view are ported as code). internal = never generated at random.
    scenarios: [
      ...defs.SCENARIOS.map((s) => scenarioMeta(s, false)),
      ...[...incidents.INCIDENT_SCENARIOS, ...secondary.SECONDARY_SCENARIOS].map((s) => scenarioMeta(s, true)),
    ],
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    scenarioSpecs: ((globalThis as any).__MRTA_SPECS as any[]).map(({ fault: _f, pick: _p, ...spec }) => spec),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    hardwareScenarioFaults: ((globalThis as any).__MRTA_HW as any[]).map((h) => ({ id: h.id, kind: h.kind, status: h.status ?? "FAILED", metrics: h.metrics, note: h.note, event: h.event, pnpFailure: !!h.pnpFailure })),
    toolApps: (await import("../../src/server/scenarios/factory")).TOOL,
    // The Knowledge Base article each scenario's hints link to (ticketHintService falls back to it).
    scenarioArticles: await (async () => {
      const kb = await import("../../src/server/knowledge/kbCatalog");
      const all = [...defs.SCENARIOS, ...incidents.INCIDENT_SCENARIOS, ...secondary.SECONDARY_SCENARIOS];
      return Object.fromEntries(all.map((s) => [s.id, kb.articleTitleForScenario(s.id) ?? null]));
    })(),
    // Major incident templates (text, scope, root parts) and how often they happen per difficulty.
    actionRisk: (await import("../../src/lib/adminRisk")).ACTION_RISK,
  incidents: {
      templates: incidents.incidentTemplates(),
      policy: (await import("../../src/server/services/majorIncidentService")).INCIDENT_POLICY,
      transitions: (await import("../../src/server/services/majorIncidentService")).INCIDENT_TRANSITIONS,
    },
    topology: { uplinks: Object.fromEntries(uplinkNames.map((n) => [n, topo.defaultUplinkFor(n)])), networkTypes: topo.NETWORK_TYPES },
  };
  // Golden outputs of the catalog FUNCTIONS, checked by the Java port's tests (CatalogGoldenTest).
  const ids = ["probe", "cmx3iwgaf00sw3vvfhcig66mi", "device-ÿ-ünïcode", ""];
  const goldens = {
    stableHashIds: ids,
    components: hw.MODEL_PROFILES.flatMap((m) => ids.map((id) => ({ model: m.model, deviceId: id, components: hw.componentsFor(m, id, 16, 512) }))),
    pnp: hw.MODEL_PROFILES.map((m) => ({ model: m.model, rows: hw.pnpFor(m) })),
    modelsWithoutPart: Object.fromEntries(hw.PHYSICAL_KINDS.map((k) => [k, hw.modelsWithoutPart(k)])),
    driverPackages: driver.DRIVER_CATALOG.map((d) => ({ instanceId: d.instanceId, deviceClass: d.deviceClass, packages: driver.driverPackagesFor(d.instanceId, d.deviceClass) })),
    newerGood: driver.DRIVER_CATALOG.flatMap((d) => [...d.versions.map((v) => v.version), "Not installed"].map((v) => ({ instanceId: d.instanceId, current: v, newer: driver.newerGoodVersion(d.instanceId, v)?.version ?? null }))),
    requiredUpdates: wu.requiredUpdates().map((u) => u.kb),
  };
  const goldenOut = join(resolve(__dirname, "..", ".."), "backend/src/test/resources/legacy/catalog-goldens.json");
  const goldenJson = JSON.stringify(goldens, null, 1) + "\n";
  const json =
    JSON.stringify(
      catalogs,
      (_k, v) => (v instanceof RegExp ? { $regex: v.source, flags: v.flags } : v),
      2
    ) + "\n";
  const out = join(resolve(__dirname, "..", ".."), "backend/src/main/resources/legacy/catalogs.json");
  if (process.argv.includes("--check")) {
    if (readFileSync(out, "utf8") !== json || readFileSync(goldenOut, "utf8") !== goldenJson) {
      console.error("legacy/catalogs.json is stale: run npx tsx scripts/migration/export-catalogs.ts");
      process.exit(1);
    }
    console.log("Catalogs are up to date.");
  } else {
    writeFileSync(out, json);
    mkdirSync(dirname(goldenOut), { recursive: true });
    writeFileSync(goldenOut, goldenJson);
    console.log(`Wrote ${out} (${(json.length / 1024).toFixed(0)} KB)`);
  }
}
main();
