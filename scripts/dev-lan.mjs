// `npm run dev`: starts `next dev` bound to 0.0.0.0, prints the URLs other computers on
// the network can use, and — if the Mac moves to a different network while running —
// restarts the dev server so next.config.ts re-detects the address for allowedDevOrigins.
// Extra args pass through to next dev (e.g. `npm run dev -- -p 3001`).
import { spawn } from "node:child_process";
import { lanAddresses, bonjourHostname } from "./lan-addresses.mjs";

const args = process.argv.slice(2);
const portIdx = args.findIndex((a) => a === "-p" || a === "--port");
const port = portIdx >= 0 ? args[portIdx + 1] : (process.env.PORT ?? "3000");
const nextBin = new URL("../node_modules/next/dist/bin/next", import.meta.url).pathname;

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

start();
