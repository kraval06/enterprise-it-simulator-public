#!/usr/bin/env node
/**
 * Reads the development outbox (mail the platform queued without SMTP: verification and password-reset links).
 *
 *   npm run dev:outbox                       newest 50 messages
 *   npm run dev:outbox -- you@example.com    only mail to that address
 *
 * The backend serves the outbox only over a direct loopback connection (LocalOnly.java): this script asks it from this
 * computer, which works when the backend runs on the host (scripts/backend.sh run). When it runs in Docker, the backend
 * sees the host as the Docker network, so the script asks from inside the container instead (`docker compose exec
 * backend curl …`), which needs the Docker access only someone on this computer has. Works on macOS, Linux and Windows.
 *
 * Which Docker stack: the one `npm run setup` created in this folder (.local-setup.json), or the Compose project named
 * by --project <name> / MRTA_COMPOSE_PROJECT (e.g. "mrta" for plain `docker compose up`). Never a guess.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function query(to) {
  return `/dev/outbox?format=json${to ? `&to=${encodeURIComponent(to)}` : ""}`;
}

function setupState() {
  const file = join(ROOT, ".local-setup.json");
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
}

/** The outbox messages (newest first), or throws with an explanation. */
export async function readOutbox({ to, backendUrl, project } = {}) {
  const state = setupState();
  const base = (backendUrl ?? process.env.MRTA_BACKEND_URL ?? `http://127.0.0.1:${state?.ports?.backend ?? 8080}`).replace(/\/$/, "");
  let direct;
  try {
    const r = await fetch(base + query(to), { headers: { accept: "application/json" }, redirect: "manual" });
    if (r.ok) return await r.json();
    direct = r.status;
  } catch (e) {
    direct = e?.cause?.code ?? String(e);
  }
  if (direct === 404) throw new Error("The development outbox is off (start the backend with MRTA_DEV_OUTBOX=true).");
  // 403: the backend is in Docker. Ask from inside that stack's backend container, as the container itself.
  const stack = project ?? process.env.MRTA_COMPOSE_PROJECT ?? state?.project;
  if (!stack) {
    throw new Error(`The backend at ${base} answered ${direct}. If it runs in Docker, start it with npm run setup, ` +
      "or name its Compose project: npm run dev:outbox -- --project <name>.");
  }
  const r = spawnSync("docker", ["compose", "-p", stack, "-f", join(ROOT, "docker-compose.yml"), "--project-directory", ROOT,
    "exec", "-T", "backend", "curl", "-sS", "-f", `http://127.0.0.1:8080${query(to)}`], { cwd: ROOT, encoding: "utf8" });
  if (r.status === 0) return JSON.parse(r.stdout);
  throw new Error(
    `Couldn't read the outbox: the backend at ${base} answered ${direct}, and the "${stack}" Docker stack's backend ` +
      `didn't answer either${r.stderr ? `: ${r.stderr.trim()}` : r.error ? `: ${r.error.message}` : ""}. Is it running (npm run status)?`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const p = args.indexOf("--project");
  const project = p >= 0 ? args.splice(p, 2)[1] : undefined;
  const to = args[0];
  readOutbox({ to, project })
    .then((messages) => {
      if (messages.length === 0) console.log(to ? `No mail to ${to}.` : "No mail yet.");
      for (const m of messages) {
        console.log(`── ${m.createdAt} · ${m.status} · to ${m.to}\n   ${m.subject}\n`);
        console.log((m.body ?? "(sent; body removed)").replace(/^/gm, "   "));
      }
    })
    .catch((e) => {
      console.error(e.message);
      process.exit(1);
    });
}
