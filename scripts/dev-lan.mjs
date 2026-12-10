// `npm run dev`: starts `next dev` bound to 0.0.0.0, prints the URLs other computers on
// the network can use, and — if the Mac moves to a different network while running —
// restarts the dev server so next.config.ts re-detects the address for allowedDevOrigins.
// Extra args pass through to next dev (e.g. `npm run dev -- -p 3001`).
//
// This is the web app alone, for frontend work. With the Spring backend (the default) it needs a backend that is already
// running; `npm run setup` starts the complete application instead. Before starting it checks the port is free (the
// setup's own web app may hold 3000) and warns when no backend answers.
import { spawn } from "node:child_process";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { lanAddresses, bonjourHostname } from "./lan-addresses.mjs";

const args = process.argv.slice(2);
const portIdx = args.findIndex((a) => a === "-p" || a === "--port");
const port = portIdx >= 0 ? args[portIdx + 1] : (process.env.PORT ?? "3000");
// fileURLToPath, not URL.pathname: on Windows the latter is "/C:/…", which Node can't open.
const nextBin = fileURLToPath(new URL("../node_modules/next/dist/bin/next", import.meta.url));
const legacy = (process.env.MRTA_BACKEND ?? "").trim().toLowerCase() === "legacy";
const backend = (process.env.MRTA_BACKEND_URL ?? "http://127.0.0.1:8080").replace(/\/$/, "");

function portInUse(p) {
  return new Promise((done) => {
    const sock = net.connect({ host: "127.0.0.1", port: Number(p) });
    sock.setTimeout(700);
    sock.once("connect", () => { sock.destroy(); done(true); });
    sock.once("timeout", () => { sock.destroy(); done(false); });
    sock.once("error", () => done(false));
  });
}

async function preflight() {
  if (await portInUse(port)) {
    console.error(`\n  Port ${port} is already in use, so the dev server can't start there.`);
    console.error("  If it's the complete app from `npm run setup`, either use it as it is, stop it (npm run stop),");
    console.error(`  or run the dev server on another port:  npm run dev -- -p ${Number(port) + 1}\n`);
    process.exit(1);
  }
  if (legacy) return;
  try {
    await fetch(`${backend}/api/v1/meta`, { signal: AbortSignal.timeout(2000) });
  } catch {
    console.warn(`\n  ! No backend answers at ${backend}. \`npm run dev\` is the web app only: start the complete application`);
    console.warn("    with `npm run setup` (or a backend on its own, see docs/LOCAL-DEVELOPMENT.md). Pages show a");
    console.warn("    \"backend isn't responding\" notice until one answers.");
  }
}

let child = null;
let current = "";
let restarting = false;

function banner(addresses) {
  const bonjour = bonjourHostname();
  console.log("\n  Enterprise IT Simulator — dev server");
  console.log(`  Local:    http://localhost:${port}`);
  for (const ip of addresses) console.log(`  Network:  http://${ip}:${port}`);
  if (bonjour) console.log(`  Bonjour:  http://${bonjour}:${port}   (stays the same when the IP changes)`);
  if (!addresses.length) console.log("  Network:  no active network detected — only localhost will work");
  console.log("");
}

function start() {
  const addresses = lanAddresses();
  current = addresses.join(",");
  banner(addresses);
  child = spawn(process.execPath, [nextBin, "dev", "-H", "0.0.0.0", ...args], { stdio: "inherit", env: process.env });
  child.on("exit", (code, signal) => {
    if (restarting) return;
    process.exit(code ?? (signal ? 1 : 0));
  });
}

function restart() {
  restarting = true;
  child.once("exit", () => {
    restarting = false;
    start();
  });
  child.kill("SIGTERM");
}

const watcher = setInterval(() => {
  const now = lanAddresses().join(",");
  if (now !== current && !restarting) {
    console.log(`\n  Network changed (${current || "none"} → ${now || "none"}) — restarting the dev server to allow the new address…`);
    restart();
  }
}, 5000);
watcher.unref();

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    clearInterval(watcher);
    if (child) child.kill(sig);
    else process.exit(0);
  });
}

await preflight();
start();
