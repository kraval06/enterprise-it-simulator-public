/**
 * The simulated Windows Update catalog — what Microsoft has "released" to the organization's
 * Windows 11 devices. Monthly cumulative updates supersede each other: a device is
 * only ever offered the newest one it lacks. Optional updates (feature update, drivers)
 * are offered but never installed by "Install all" and never required to be current.
 */
export type UpdateClassification = "Security" | "Update" | "Definition" | "Feature" | "Driver";

export interface CatalogUpdate {
  kb: string;
  title: string;
  classification: UpdateClassification;
  /** Cumulative updates supersede older cumulatives. */
  cumulative?: boolean;
  optional?: boolean;
  requiresRestart: boolean;
  released: string; // ISO date
  sizeMB: number;
  /** Feature updates move the device to this Windows 11 version on restart. */
  osVersion?: string;
}

export const UPDATE_CATALOG: CatalogUpdate[] = [
  { kb: "KB5062553", title: "2026-07 Cumulative Update for Windows 11 for x64-based Systems (KB5062553)", classification: "Security", cumulative: true, requiresRestart: true, released: "2026-07-14", sizeMB: 612 },
  { kb: "KB5063875", title: "2026-08 Cumulative Update for Windows 11 for x64-based Systems (KB5063875)", classification: "Security", cumulative: true, requiresRestart: true, released: "2026-08-11", sizeMB: 634 },
  { kb: "KB5065426", title: "2026-09 Cumulative Update for Windows 11 for x64-based Systems (KB5065426)", classification: "Security", cumulative: true, requiresRestart: true, released: "2026-09-08", sizeMB: 651 },
  { kb: "KB5066835", title: "2026-10 Cumulative Update for Windows 11 for x64-based Systems (KB5066835)", classification: "Security", cumulative: true, requiresRestart: true, released: "2026-10-13", sizeMB: 668 },
  { kb: "KB5067112", title: "2026-10 Cumulative Update for .NET Framework 3.5 and 4.8.1 for Windows 11 (KB5067112)", classification: "Update", requiresRestart: true, released: "2026-10-13", sizeMB: 74 },
  { kb: "KB2267602", title: "Security Intelligence Update for Microsoft Defender Antivirus - KB2267602 (Version 1.441.212.0)", classification: "Definition", requiresRestart: false, released: "2026-10-30", sizeMB: 2 },
  { kb: "KB5068861", title: "Feature update to Windows 11, version 24H2", classification: "Feature", optional: true, requiresRestart: true, released: "2026-10-01", sizeMB: 3900, osVersion: "24H2" },
  { kb: "DRV-31.0.101.5590", title: "Intel Corporation - Display - 31.0.101.5590", classification: "Driver", optional: true, requiresRestart: false, released: "2026-09-22", sizeMB: 410 },
];

export const catalogUpdate = (kb: string) => UPDATE_CATALOG.find((u) => u.kb === kb);

/** Updates a device must have installed to count as up to date: the newest cumulative,
 * plus every other non-optional, non-cumulative update. */
export function requiredUpdates(): CatalogUpdate[] {
  const newestCumulative = UPDATE_CATALOG.filter((u) => u.cumulative).sort((a, b) => b.released.localeCompare(a.released))[0];
  return UPDATE_CATALOG.filter((u) => !u.optional && (!u.cumulative || u === newestCumulative));
}

/** Seeded history: everything up to the September cumulative was installed on schedule. */
export const BASELINE_INSTALLED_KBS = ["KB5062553", "KB5063875", "KB5065426"];
