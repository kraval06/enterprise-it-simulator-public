import type { SpawnSyncOptions, SpawnSyncReturns } from "node:child_process";
export const PLACEHOLDER_MARKER: string;
export type PrismaClientState = { ready: true } | { ready: false; reason: string };
export function prismaClientState(root: string): PrismaClientState;
export function ensurePrismaClient(
  root: string,
  options?: {
    env?: NodeJS.ProcessEnv;
    run?: (command: string, args: string[], options: SpawnSyncOptions) => Pick<SpawnSyncReturns<unknown>, "status" | "error">;
    log?: (message: string) => void;
  },
): boolean;
