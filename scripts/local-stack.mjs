#!/usr/bin/env node
/**
 * The complete application on your own computer, with Docker (Windows, macOS, Linux):
 *
 *   npm run setup     build and start PostgreSQL, the backend and the frontend, install the baseline organization if
 *                     it's missing, and print the address. Safe to run again (it only starts what isn't running).
 *                     Options: --frontend-port N --backend-port N --db-port N (remembered), --no-open.
 *   npm run stop      stop it; every account, environment and snapshot is kept.
 *   npm run status    what is running.
 *   npm run reset     delete this installation's containers and data (asks you to type its name; --confirm <name>).
 *
 * Isolation: everything belongs to one Docker Compose project of its own (default "enterprise-it-simulator", recorded in
 * the git-ignored .local-setup.json), never "mrta" (the name docker-compose.yml uses for plain `docker compose`), so
 * its containers, network and volumes are separate from any other stack. Before acting, the script checks that the
 * project's containers were created from this folder. It never stops, removes or reconfigures anything else, and it
 * reports busy ports instead of freeing them.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const STATE_FILE = join(ROOT, ".local-setup.json");
export const DEFAULT_PROJECT = "enterprise-it-simulator";
/** Compose projects this script never acts on: the developer stack and production use these names. */
export const PROTECTED_PROJECTS = ["mrta", "mrta-prod"];
export const DEFAULT_PORTS = { frontend: 3000, backend: 8080, db: 5433 };
const COMPOSE_FILE = join(ROOT, "docker-compose.yml");
const MIN_NODE = 22;

// ── pure helpers (unit-tested in tests/local-stack.test.ts) ────────────────────────────────────────────────────────────

export function parseOptions(argv) {
  const o = { ports: {}, open: true, confirm: null };
  const portFlags = { "--frontend-port": "frontend", "--backend-port": "backend", "--db-port": "db" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a in portFlags) {
      const n = Number(argv[++i]);
      if (!Number.isInteger(n) || n < 1024 || n > 65535) throw new Error(`${a} needs a port number between 1024 and 65535`);
      o.ports[portFlags[a]] = n;
    } else if (a === "--no-open") o.open = false;
    else if (a === "--confirm") o.confirm = argv[++i] ?? "";
    else throw new Error(`Unknown option ${a}`);
  }
  return o;
}

/** A project name for a first setup: the default, or the default with a number when another stack already has it. */
export function chooseProject(takenNames) {
  const taken = new Set(takenNames.map((n) => n.toLowerCase()));
  if (!taken.has(DEFAULT_PROJECT)) return DEFAULT_PROJECT;
  for (let i = 2; ; i++) if (!taken.has(`${DEFAULT_PROJECT}-${i}`)) return `${DEFAULT_PROJECT}-${i}`;
}

export function validProjectName(name) {
  return typeof name === "string" && /^[a-z0-9][a-z0-9_-]*$/.test(name) && !PROTECTED_PROJECTS.includes(name);
}

/** Same folder? Case-insensitive on Windows and macOS (their default file systems), separators normalized. */
export function samePath(a, b, platform = process.platform) {
  const norm = (p) => {
    let s = String(p).replaceAll("\\", "/").replace(/\/+$/, "");
    if (platform === "win32" || platform === "darwin") s = s.toLowerCase();
    return s;
  };
  return norm(a) === norm(b);
}

/** Ports that are wanted twice. */
export function duplicatePorts(ports) {
  const seen = new Map();
  for (const [k, v] of Object.entries(ports)) seen.set(v, [...(seen.get(v) ?? []), k]);
  return [...seen.entries()].filter(([, ks]) => ks.length > 1).map(([p, ks]) => `${p} (${ks.join(", ")})`);
}

/** `docker compose ls --format json` / `ps --format json`: a JSON array, or one object per line (newer Compose). */
export function parseJsonList(text) {
  const t = (text ?? "").trim();
  if (!t) return [];
  if (t.startsWith("[")) return JSON.parse(t);
  return t.split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
}

// ── Docker ────────────────────────────────────────────────────────────────────────────────────────────────────────────

function docker(args, opts = {}) {
  const r = spawnSync("docker", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...opts });
  if (r.error) return { status: -1, stdout: "", stderr: r.error.message };
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

function composeArgs(state, args) {
  return ["compose", "-p", state.project, "-f", COMPOSE_FILE, "--project-directory", ROOT, ...args];
}

function composeEnv(state) {
  const env = { ...process.env };
  delete env.COMPOSE_PROJECT_NAME;
  delete env.COMPOSE_FILE;
  return { ...env, MRTA_FRONTEND_PORT: String(state.ports.frontend), MRTA_BACKEND_PORT: String(state.ports.backend), MRTA_POSTGRES_PORT: String(state.ports.db) };
}

function compose(state, args, opts = {}) {
  return docker(composeArgs(state, args), { env: composeEnv(state), ...opts });
}

/** Streams output (builds take minutes); resolves with the exit code. */
function composeLive(state, args) {
  return new Promise((done) => {
    const child = spawn("docker", composeArgs(state, args), { stdio: "inherit", env: composeEnv(state) });
    child.on("error", () => done(-1));
    child.on("exit", (code) => done(code ?? 1));
  });
}

function fail(message) {
  console.error(`\n✖ ${message}\n`);
  process.exit(1);
}

function preflight() {
  const major = Number(process.versions.node.split(".")[0]);
  if (major < MIN_NODE) fail(`Node.js ${MIN_NODE} or newer is required (this is ${process.versions.node}). Install it from https://nodejs.org.`);
  const info = docker(["info", "--format", "{{.ServerVersion}} {{.MemTotal}} {{.OSType}}"]);
  if (info.status === -1) fail("Docker isn't installed (or not on PATH). Install Docker Desktop: https://www.docker.com/products/docker-desktop/");
  if (info.status !== 0) fail("Docker isn't running. Start Docker Desktop, wait until it says it's running, then try again.");
  const [, mem, os] = info.stdout.trim().split(" ");
  if (os && os !== "linux") fail("Docker is in Windows-containers mode. In Docker Desktop, choose \"Switch to Linux containers…\", then try again.");
  if (Number(mem) > 0 && Number(mem) < 3.5 * 1024 ** 3) {
    console.warn(`! Docker has ${(Number(mem) / 1024 ** 3).toFixed(1)} GB of memory; 4 GB or more is recommended (Docker Desktop > Settings > Resources).`);
  }
  const v = docker(["compose", "version", "--short"]);
  if (v.status !== 0) fail("Docker Compose v2 is required (it comes with Docker Desktop).");
  const [maj, min] = v.stdout.trim().replace(/^v/, "").split(".").map(Number);
  if (maj < 2 || (maj === 2 && min < 20)) fail(`Docker Compose 2.20 or newer is required (this is ${v.stdout.trim()}). Update Docker Desktop.`);
}

/** Compose project names in use on this Docker host, from containers and volumes (a stopped or down project counts). */
function existingProjects() {
  const names = new Set();
  const ls = docker(["compose", "ls", "-a", "--format", "json"]);
  if (ls.status === 0) for (const p of parseJsonList(ls.stdout)) if (p.Name) names.add(p.Name);
  const vols = docker(["volume", "ls", "--filter", "label=com.docker.compose.project", "--format", '{{.Label "com.docker.compose.project"}}']);
  if (vols.status === 0) for (const n of vols.stdout.split(/\r?\n/)) if (n.trim()) names.add(n.trim());
  return [...names];
}

/** Folders the project's containers were created from (Compose labels each container). */
function containerFolders(project) {
  const r = docker(["ps", "-a", "--filter", `label=com.docker.compose.project=${project}`, "--format", '{{.Names}}\t{{.Label "com.docker.compose.project.working_dir"}}']);
  if (r.status !== 0) fail(`Couldn't list Docker containers: ${r.stderr.trim()}`);
  return r.stdout.split(/\r?\n/).filter(Boolean).map((l) => {
    const [name, dir] = l.split("\t");
    return { name, dir };
  });
}

/** Refuses to act on a project that isn't this installation's (protected name, or containers from another folder). */
function assertOwned(state) {
  if (!validProjectName(state.project)) fail(`"${state.project}" isn't a project this script manages (see ${STATE_FILE}).`);
  const foreign = containerFolders(state.project).filter((c) => !samePath(c.dir, ROOT));
  if (foreign.length) {
    fail(`The Docker project "${state.project}" belongs to another folder (${foreign[0].dir}), not ${ROOT}. ` +
      `Nothing was changed. Remove ${STATE_FILE} and run npm run setup again to use a new project name.`);
  }
}

function readState() {
  if (!existsSync(STATE_FILE)) return null;
  const s = JSON.parse(readFileSync(STATE_FILE, "utf8"));
  return { project: s.project, ports: { ...DEFAULT_PORTS, ...(s.ports ?? {}) } };
}

function writeState(state) {
  writeFileSync(STATE_FILE, JSON.stringify({ project: state.project, ports: state.ports }, null, 2) + "\n");
}

function running(state) {
  const r = compose(state, ["ps", "--format", "json"]);
  return r.status === 0 ? parseJsonList(r.stdout).filter((c) => c.State === "running") : [];
}

/** True when something accepts connections on 127.0.0.1:port or the port can't be bound there. */
function portBusy(port) {
  return new Promise((done) => {
    const sock = net.connect({ host: "127.0.0.1", port });
    sock.setTimeout(700);
    sock.once("connect", () => { sock.destroy(); done(true); });
    const tryBind = () => {
      sock.destroy();
      const srv = net.createServer();
      srv.once("error", () => done(true));
      srv.listen({ host: "127.0.0.1", port, exclusive: true }, () => srv.close(() => done(false)));
    };
    sock.once("timeout", tryBind);
    sock.once("error", tryBind);
  });
}

/** Which container publishes a host port, if one does (so the message can name it). */
function containerOnPort(port) {
  const r = docker(["ps", "--format", "{{.Names}}\t{{.Ports}}"]);
  if (r.status !== 0) return null;
  const line = r.stdout.split(/\r?\n/).find((l) => new RegExp(`:${port}->`).test(l));
  return line ? line.split("\t")[0] : null;
}

async function checkPorts(state) {
  const dup = duplicatePorts(state.ports);
  if (dup.length) fail(`The same port is chosen twice: ${dup.join("; ")}.`);
  if (running(state).length) return; // our own stack holds them; Compose reports any real change
  const labels = { frontend: "web app", backend: "backend API", db: "PostgreSQL" };
  const busy = [];
  for (const [k, port] of Object.entries(state.ports)) {
    if (await portBusy(port)) busy.push({ k, port, by: containerOnPort(port) });
  }
  if (!busy.length) return;
  const lines = busy.map((b) => `  • ${b.port} (${labels[b.k]})${b.by ? `: used by the Docker container "${b.by}"` : ": used by another program"}`);
  const flags = { frontend: "--frontend-port", backend: "--backend-port", db: "--db-port" };
  const suggestion = busy.map((b) => `${flags[b.k]} ${b.port + 100}`).join(" ");
  fail(`These ports are already in use:\n${lines.join("\n")}\n\nNothing was stopped or changed. Either stop whatever uses them yourself ` +
    `(if it's \`npm run dev\`, press Ctrl+C in its terminal), or choose other ports, for example:\n\n  npm run setup -- ${suggestion}\n\n` +
    "(The ports you choose are remembered for the next npm run setup.)");
}

function baselineInstalled(state) {
  const r = compose(state, ["exec", "-T", "postgres", "psql", "-U", "postgres", "-d", "mrta", "-tAc",
    "SELECT count(*) FROM environment_template WHERE code = 'baseline'"]);
  if (r.status !== 0) fail(`Couldn't check the database: ${r.stderr.trim()}`);
  return Number(r.stdout.trim()) > 0;
}

function installBaseline(state) {
  console.log("\n▸ Building the baseline organization (once per installation, about a minute)…");
  const dir = mkdtempSync(join(tmpdir(), "eits-baseline-"));
  try {
    const file = join(dir, "baseline.db");
    const b = spawnSync(process.execPath, [join(ROOT, "scripts", "migration", "build-baseline.mjs"), file], { cwd: ROOT, stdio: ["ignore", "inherit", "inherit"] });
    if (b.status !== 0) fail("Building the baseline failed (see above). Did `npm install` finish without errors?");
    console.log("▸ Installing it into the database…");
    const r = compose(state, ["run", "--rm", "--no-deps", "-T", "--entrypoint", "sh", "backend", "-c",
      "cat > /tmp/baseline.db && exec java org.springframework.boot.loader.launch.JarLauncher --spring.main.web-application-type=none " +
      "--mrta.heartbeat.enabled=false --mrta.tool=install-baseline --mrta.import.source=/tmp/baseline.db"],
      { input: readFileSync(file), stdio: ["pipe", "inherit", "inherit"] });
    if (r.status !== 0) fail("Installing the baseline failed (see above).");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  if (!baselineInstalled(state)) fail("The baseline still isn't installed after installing it (see above).");
}

function openBrowser(url) {
  const [cmd, args] = process.platform === "darwin" ? ["open", [url]] : process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] : ["xdg-open", [url]];
  try {
    spawn(cmd, args, { stdio: "ignore", detached: true }).on("error", () => {}).unref();
  } catch {
    // the address is printed anyway
  }
}

// ── commands ──────────────────────────────────────────────────────────────────────────────────────────────────────────

async function setup(opts) {
  preflight();
  let state = readState();
  if (!state) {
    state = { project: chooseProject([...existingProjects(), ...PROTECTED_PROJECTS]), ports: { ...DEFAULT_PORTS } };
    console.log(`▸ New installation: Docker project "${state.project}" (separate from any other stack).`);
  }
  state.ports = { ...state.ports, ...opts.ports };
  assertOwned(state);
  await checkPorts(state);
  writeState(state);

  console.log("▸ Building and starting PostgreSQL, the backend and the web app. The first time takes several minutes…\n");
  const code = await composeLive(state, ["up", "-d", "--build", "--wait", "--wait-timeout", "900"]);
  if (code !== 0) {
    fail(`Starting the containers failed (exit ${code}). See the messages above; the logs are in \`docker compose -p ${state.project} logs\`.` +
      "\nIf a port is reported as already allocated, choose others: npm run setup -- --frontend-port 3100 --backend-port 8180 --db-port 5533");
  }
  if (baselineInstalled(state)) console.log("\n▸ Baseline organization: already installed.");
  else installBaseline(state);

  const url = `http://localhost:${state.ports.frontend}/platform/login`;
  console.log(`
✔ Enterprise IT Simulator is running:  ${url}

  Create an account (or try the guest demo). Without a mail server, verification and password-reset messages
  stay in a local outbox: read them with   npm run dev:outbox   (add  -- you@example.com  to filter).

  npm run stop     stop (your accounts and data are kept)      npm run setup   start again
  npm run status   what's running                              npm run reset   delete this installation's data
`);
  if (opts.open) openBrowser(url);
}

function stop() {
  const state = readState();
  if (!state) fail("Nothing to stop: npm run setup hasn't been run in this folder.");
  preflight();
  assertOwned(state);
  const r = compose(state, ["stop"], { stdio: ["ignore", "inherit", "inherit"] });
  if (r.status !== 0) fail("Stopping failed (see above).");
  console.log(`\n✔ Stopped. Your data is kept; npm run setup starts it again.`);
}

function status() {
  const state = readState();
  if (!state) return console.log("Not set up in this folder yet: run npm run setup.");
  preflight();
  console.log(`Docker project: ${state.project}   web app: http://localhost:${state.ports.frontend}   backend port ${state.ports.backend}   PostgreSQL port ${state.ports.db}\n`);
  compose(state, ["ps", "-a"], { stdio: ["ignore", "inherit", "inherit"] });
}

async function reset(opts) {
  const state = readState();
  if (!state) fail("Nothing to reset: npm run setup hasn't been run in this folder.");
  preflight();
  assertOwned(state);
  const containers = containerFolders(state.project).map((c) => c.name);
  const vols = docker(["volume", "ls", "--filter", `label=com.docker.compose.project=${state.project}`, "--format", "{{.Name}}"]);
  const volumes = vols.stdout.split(/\r?\n/).filter(Boolean);
  if (!containers.length && !volumes.length) return console.log(`Nothing to delete: project "${state.project}" has no containers or volumes.`);
  console.log(`This permanently deletes the "${state.project}" installation in ${ROOT}:
  containers: ${containers.join(", ") || "none"}
  volumes (every account, environment and snapshot): ${volumes.join(", ") || "none"}
Nothing else (no other Docker project, image or volume) is touched. Your files in this folder are kept.`);
  let answer = opts.confirm;
  if (answer === null) {
    if (!process.stdin.isTTY) fail(`Not confirmed. Run it in a terminal, or pass --confirm ${state.project}.`);
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    answer = (await rl.question(`\nType the project name (${state.project}) to delete it: `)).trim();
    rl.close();
  }
  if (answer !== state.project) fail("Not confirmed: nothing was deleted.");
  const r = compose(state, ["down", "--volumes", "--remove-orphans"], { stdio: ["ignore", "inherit", "inherit"] });
  if (r.status !== 0) fail("Deleting failed (see above).");
  console.log("\n✔ Deleted. npm run setup creates a fresh installation.");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, ...rest] = process.argv.slice(2);
  let opts;
  try {
    opts = parseOptions(rest);
  } catch (e) {
    fail(e.message);
  }
  const commands = { setup: () => setup(opts), stop, status, reset: () => reset(opts) };
  if (!commands[command]) fail("Usage: node scripts/local-stack.mjs setup|stop|status|reset");
  Promise.resolve(commands[command]()).catch((e) => fail(e?.message ?? String(e)));
}
