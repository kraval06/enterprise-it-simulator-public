/** Shared helpers for `npm run org:migrate` and `npm run org:restore`. */
import { existsSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { join, resolve } from "node:path";

export const ROOT = resolve(__dirname, "..", "..");

/** Load .env into process.env for keys that aren't already set (DATABASE_URL, …). */
export function loadDotEnv() {
  const file = join(ROOT, ".env");
  if (!existsSync(file)) return;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
    if (!m || process.env[m[1]] !== undefined) continue;
    process.env[m[1]] = m[2].replace(/^"(.*)"$/, "$1").replace(/^'(.*)'$/, "$1");
  }
}

export function flag(name: string) {
  return process.argv.includes(`--${name}`);
}

export function option(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  if (i >= 0) return process.argv[i + 1];
  const eq = process.argv.find((a) => a.startsWith(`--${name}=`));
  return eq?.slice(name.length + 3);
}

/**
 * Line-based prompts that work both interactively and with piped input (tests): lines are
 * queued as they arrive, so answers typed ahead aren't lost. End of input aborts.
 */
export class Prompter {
  private lines: string[] = [];
  private waiting: ((l: string | null) => void) | null = null;
  private closed = false;
  private rl = createInterface({ input: process.stdin, terminal: process.stdin.isTTY ?? false });

  constructor() {
    this.rl.on("line", (l) => {
      if (this.waiting) {
        const w = this.waiting;
        this.waiting = null;
        w(l);
      } else this.lines.push(l);
    });
    this.rl.on("close", () => {
      this.closed = true;
      if (this.waiting) {
        const w = this.waiting;
        this.waiting = null;
        w(null);
      }
    });
  }

  private next(): Promise<string | null> {
    if (this.lines.length) return Promise.resolve(this.lines.shift()!);
    if (this.closed) return Promise.resolve(null);
    return new Promise((r) => (this.waiting = r));
  }

  /** Ask with a default; `check` returns a problem to re-ask. */
  async ask(question: string, def: string, check?: (v: string) => string | null): Promise<string> {
    for (let attempt = 0; attempt < 5; attempt++) {
      process.stdout.write(`${question}${def ? ` [${def}]` : ""}: `);
      const line = await this.next();
      if (line === null) throw new CliAbort("Input ended before every answer was given; nothing was changed.");
      if (!process.stdin.isTTY) process.stdout.write(`${line}\n`);
      const v = line.trim() || def;
      const problem = check?.(v) ?? null;
      if (!problem) return v;
      console.log(`  ✗ ${problem}`);
    }
    throw new CliAbort("Too many invalid answers; nothing was changed.");
  }

  /** Exact confirmation phrase. */
  async confirm(question: string, phrase: string): Promise<boolean> {
    process.stdout.write(`${question} `);
    const line = await this.next();
    if (!process.stdin.isTTY && line !== null) process.stdout.write(`${line}\n`);
    return line !== null && line.trim() === phrase;
  }

  close() {
    this.rl.close();
  }
}

export class CliAbort extends Error {}

export const hr = (title = "") => console.log(`\n── ${title} ${"─".repeat(Math.max(4, 76 - title.length))}`);
