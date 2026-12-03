/**
 * Process-wide flag held while a simulation restart is running (see
 * src/server/services/simulationService.ts). The background ticket generator checks it
 * so it never injects a fault/ticket in the middle of a reset, and a second restart
 * request is rejected instead of racing the first. globalThis-backed for the same
 * dev-mode module re-evaluation reason as src/lib/prisma.ts.
 */
const globalForLock = globalThis as unknown as { __mrtaSimulationRestartInProgress?: boolean };

export function isSimulationRestartInProgress(): boolean {
  return globalForLock.__mrtaSimulationRestartInProgress === true;
}

/** Returns false (and does nothing) if a restart already holds the lock. */
export function tryAcquireSimulationLock(): boolean {
  if (globalForLock.__mrtaSimulationRestartInProgress) return false;
  globalForLock.__mrtaSimulationRestartInProgress = true;
  return true;
}

export function releaseSimulationLock() {
  globalForLock.__mrtaSimulationRestartInProgress = false;
}
