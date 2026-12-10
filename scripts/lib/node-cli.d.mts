export interface CliOptions {
  root: string;
  platform?: NodeJS.Platform;
  readManifest?: (file: string) => { bin?: string | Record<string, string> };
  binName?: string;
}
export function packageCli(pkg: string, options: CliOptions): string;
export function nodeCli(pkg: string, args?: string[], options?: CliOptions & { execPath?: string }): { command: string; args: string[] };
export { sqliteFileUrl } from "./sqlite-url.mjs";
