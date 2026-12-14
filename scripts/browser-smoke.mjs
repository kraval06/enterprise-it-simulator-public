#!/usr/bin/env node
/**
 * Browser smoke test: drives the production build in headless Chrome over the DevTools
 * protocol (Node 22's built-in WebSocket — no Playwright dependency) and records every
 * console error/warning, uncaught exception and React warning per page.
 *
 *   npm run build && npm run test:browser                  Spring Boot backend (the default)
 *   npm run build:legacy && npm run test:browser:legacy    legacy backend (MRTA_BACKEND=legacy)
 *
 * Safety: it never touches prisma/dev.db. It copies it into a temp directory and starts
 * `next start` on that copy (DATABASE_URL), so in legacy mode sign-ins, reservations and portal tickets
 * created here vanish with the copy. Server and Chrome are stopped by PID at the end.
 * The admin password is read from .env (MRTA_ADMIN_PASSWORD) and never printed.
 *
 * Spring mode (the default; the Spring backend running on MRTA_BACKEND_URL): the build in .next. A throwaway platform
 * account gets a freshly provisioned environment (the baseline), its simulated administrator password is set from .env,
 * and every tab signs in to the platform and activates it before the same walk-through. The environment is deleted at
 * the end. Legacy mode (SMOKE_BACKEND=legacy): the build in .next-legacy, on the copy of dev.db.
 *
 * Exit code 1 if any page logs an error, a React warning (e.g. duplicate keys), or a
 * step fails. Warnings that aren't React's are reported but don't fail the run.
 */
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { readOutbox } from "./dev-outbox.mjs";

const ROOT = resolve(import.meta.dirname, "..");
const PORT = Number(process.env.SMOKE_PORT ?? 3100);
const CDP_PORT = Number(process.env.SMOKE_CDP_PORT ?? 9333);
const BASE = `http://127.0.0.1:${PORT}`;
const CHROME = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

// Settings come from the environment or, when there is one, the gitignored .env (a fresh clone may have none).
const env = Object.fromEntries(
  (existsSync(join(ROOT, ".env")) ? readFileSync(join(ROOT, ".env"), "utf8") : "")
    .split("\n")
    .map((l) => l.match(/^\s*([A-Z0-9_]+)\s*=\s*"?(.*?)"?\s*$/))
    .filter(Boolean)
    .map((m) => [m[1], m[2]])
);
const adminPassword = process.env.MRTA_ADMIN_PASSWORD ?? env.MRTA_ADMIN_PASSWORD;
if (!adminPassword) throw new Error("MRTA_ADMIN_PASSWORD is not set (.env)");
// Spring by default (npm run build && npm run test:browser); SMOKE_BACKEND=legacy for the legacy build
// (npm run build:legacy && npm run test:browser:legacy).
const SPRING = (process.env.SMOKE_BACKEND ?? "spring") !== "legacy";
const DIST = SPRING ? ".next" : ".next-legacy";
const SPRING_URL = (process.env.MRTA_BACKEND_URL ?? "http://127.0.0.1:8080").replace(/\/$/, "");
if (!existsSync(join(ROOT, DIST, "BUILD_ID"))) throw new Error(`No production build: run \`npm run ${SPRING ? "build:spring" : "build"}\` first.`);

const dir = mkdtempSync(join(tmpdir(), "mrta-browser-"));
const dbCopy = join(dir, "smoke.db");
// SMOKE_SOURCE_DB: run against another database (e.g. an org-migrated copy); it is copied too.
// Spring mode never reads it, so a fresh clone without prisma/dev.db can run the Spring walk-through.
if (!SPRING || process.env.SMOKE_SOURCE_DB) copyFileSync(process.env.SMOKE_SOURCE_DB ?? join(ROOT, "prisma", "dev.db"), dbCopy);
const DATABASE_URL = `file:${dbCopy}`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const procs = [];
function stopAll() {
  for (const p of procs) if (p.exitCode === null) p.kill("SIGTERM");
}
process.on("exit", stopAll);

async function waitFor(fn, ms, what) {
  const end = Date.now() + ms;
  for (;;) {
    try {
      const v = await fn();
      if (v) return v;
    } catch {
      // not ready yet
    }
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await sleep(250);
  }
}

// ---- spring mode: a fresh environment on the backend -----------------------------------
const PLATFORM_EMAIL = "browser-smoke@example.test";
const PLATFORM_PASSWORD = "browser smoke password";
let springEnv = null;
/** The simulated administrator: the configured one (MRTA_ADMIN_USERNAME, default `admin`) on the legacy database;
 * the baseline's own administrator in spring mode. */
let ADMIN_USER = process.env.MRTA_ADMIN_USERNAME?.trim() || env.MRTA_ADMIN_USERNAME?.trim() || "admin";
async function platformSession() {
  const jar = new Map();
  const send = async (method, path, body) => {
    const headers = { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; ") };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (method !== "GET" && jar.has("XSRF-TOKEN")) headers["x-xsrf-token"] = decodeURIComponent(jar.get("XSRF-TOKEN"));
    const res = await fetch(SPRING_URL + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: "manual" });
    for (const c of res.headers.getSetCookie()) {
      const kv = c.split(";")[0];
      jar.set(kv.slice(0, kv.indexOf("=")), kv.slice(kv.indexOf("=") + 1));
    }
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  await send("GET", "/api/v1/auth/csrf");
  if ((await send("POST", "/api/v1/auth/login", { email: PLATFORM_EMAIL, password: PLATFORM_PASSWORD })).status !== 200) {
    const reg = await send("POST", "/api/v1/auth/register", { email: PLATFORM_EMAIL, displayName: "Browser Smoke", password: PLATFORM_PASSWORD });
    if (reg.status !== 201) throw new Error(`platform sign-up failed: ${reg.status} ${JSON.stringify(reg.body)}`);
  }
  await send("GET", "/api/v1/auth/csrf");
  return send;
}
if (SPRING) {
  const send = await platformSession();
  // The account is the smoke's own throwaway (sign-up provisions one environment, and there's a per-trainee limit):
  // start every run from a fresh baseline.
  for (const e of (await send("GET", "/api/v1/environments")).body ?? []) {
    const d = await send("DELETE", `/api/v1/environments/${e.id}`, { confirmName: e.name });
    if (d.status !== 204) throw new Error(`couldn't clear the smoke account's environment ${e.id}: ${d.status}`);
  }
  const created = await send("POST", "/api/v1/environments", { name: `Browser smoke ${new Date().toISOString().slice(0, 19)}` });
  if (created.status !== 201) throw new Error(`environment create failed: ${created.status} ${JSON.stringify(created.body)}`);
  springEnv = created.body;
  springEnv = await waitFor(async () => {
    const r = await send("GET", `/api/v1/environments/${springEnv.id}`);
    if (r.body?.status === "FAILED") throw new Error(`provisioning failed: ${r.body.provisioningError}`);
    return r.body?.status === "READY" ? r.body : null;
  }, 300_000, "environment provisioning");
  const pw = await send("PUT", `/api/v1/environments/${springEnv.id}/sim-admin/password`, { password: adminPassword });
  if (pw.status >= 300) throw new Error(`setting the simulated administrator password failed: ${pw.status}`);
  ADMIN_USER = pw.body.username;
}
async function deleteSpringEnv() {
  if (!springEnv) return;
  const send = await platformSession();
  const r = await send("DELETE", `/api/v1/environments/${springEnv.id}`, { confirmName: springEnv.name });
  if (r.status !== 204) console.warn(`couldn't delete the smoke environment ${springEnv.id}: ${r.status}`);
}

// ---- server on the database copy ------------------------------------------------------
const server = spawn(join(ROOT, "node_modules", ".bin", "next"), ["start", "-p", String(PORT), "-H", "127.0.0.1"], {
  cwd: ROOT,
  // Spring mode keeps DATABASE_URL on the throwaway copy too: nothing should read it, and if something did, it reads the copy.
  env: { ...process.env, DATABASE_URL, NODE_ENV: "production", MRTA_NEXT_DIST_DIR: DIST, ...(SPRING ? { MRTA_BACKEND: "spring", MRTA_BACKEND_URL: SPRING_URL } : { MRTA_BACKEND: "legacy" }) },
  stdio: ["ignore", "pipe", "pipe"],
});
procs.push(server);
let serverLog = "";
server.stdout.on("data", (d) => (serverLog += d));
server.stderr.on("data", (d) => (serverLog += d));
await waitFor(async () => (await fetch(`${BASE}/login`)).ok, 60_000, "the server");

// ---- Chrome (one browser connection; each tab is a flattened CDP session) -------------
const chrome = spawn(CHROME, ["--headless=new", `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${join(dir, "chrome")}`, "--no-first-run", "--no-default-browser-check", "--window-size=1600,1000", "about:blank"], { stdio: "ignore" });
procs.push(chrome);
const version = await waitFor(async () => (await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`)).json(), 30_000, "Chrome");
const ws = new WebSocket(version.webSocketDebuggerUrl);
await new Promise((r, j) => ((ws.onopen = r), (ws.onerror = j)));

let seq = 0;
const pending = new Map();
const listeners = [];
ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m.id && pending.has(m.id)) {
    const { res, rej } = pending.get(m.id);
    pending.delete(m.id);
    if (m.error) rej(new Error(m.error.message));
    else res(m.result);
  } else if (m.method) listeners.forEach((l) => l(m));
};
const sendRaw = (method, params = {}, sessionId) => new Promise((res, rej) => (pending.set(++seq, { res, rej }), ws.send(JSON.stringify({ id: seq, method, params, ...(sessionId ? { sessionId } : {}) }))));

// ---- console capture (every tab) -------------------------------------------------------
let step = "start";
const messages = [];
/** Errors a step provokes on purpose (a refused request it checks for): only in that step, only that request. */
const expectedErrors = [];
const expectError = (re) => expectedErrors.push({ step, re });
const text = (args) => args.map((a) => a.value ?? a.description ?? "").join(" ");
listeners.push((m) => {
  const where = tabNames.get(m.sessionId) ?? "?";
  if (m.method === "Runtime.consoleAPICalled" && ["error", "warning", "assert"].includes(m.params.type)) messages.push({ step, tab: where, level: m.params.type, text: text(m.params.args) });
  if (m.method === "Runtime.exceptionThrown") messages.push({ step, tab: where, level: "exception", text: m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text });
  if (m.method === "Log.entryAdded" && ["error", "warning"].includes(m.params.entry.level)) messages.push({ step, tab: where, level: `log-${m.params.entry.level}`, text: `${m.params.entry.text} ${m.params.entry.url ?? ""}`.trim() });
});
const tabNames = new Map();

/** A tab, optionally in its own browser context (separate cookies = separate sign-in). */
let openTab = async function openTab(name, browserContextId) {
  const { targetId } = await sendRaw("Target.createTarget", { url: "about:blank", ...(browserContextId ? { browserContextId } : {}) });
  const { sessionId } = await sendRaw("Target.attachToTarget", { targetId, flatten: true });
  tabNames.set(sessionId, name);
  const send = (method, params = {}) => sendRaw(method, params, sessionId);
  await send("Runtime.enable");
  await send("Log.enable");
  await send("Page.enable");
  const t = {
    name,
    sessionId,
    navigations: 0,
    async evaluate(expression) {
      const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
      return r.result.value;
    },
    async goto(path) {
      const loaded = new Promise((r) => listeners.push(function once(m) {
        if (m.sessionId === sessionId && m.method === "Page.loadEventFired") {
          listeners.splice(listeners.indexOf(once), 1);
          r();
        }
      }));
      await send("Page.navigate", { url: `${BASE}${path}` });
      await Promise.race([loaded, sleep(20_000)]);
      await sleep(1500); // hydration + first data fetches
    },
    async reload() {
      const loaded = new Promise((r) => listeners.push(function once(m) {
        if (m.sessionId === sessionId && m.method === "Page.loadEventFired") {
          listeners.splice(listeners.indexOf(once), 1);
          r();
        }
      }));
      await send("Page.reload", {});
      await Promise.race([loaded, sleep(20_000)]);
      await sleep(1500);
    },
    close: () => sendRaw("Target.closeTarget", { targetId }),
  };
  // Count real document navigations (to prove updates arrive without a reload).
  listeners.push((m) => {
    if (m.sessionId === sessionId && m.method === "Page.frameNavigated" && !m.params.frame.parentId) t.navigations++;
  });
  return t;
}

/** A tab with no platform sign-in (the guest demo steps start signed out). */
const openRawTab = openTab;

/** Spring mode: every new tab signs in to the platform and opens the smoke environment, like a trainee would. */
if (SPRING) {
  const plain = openTab;
  openTab = async (name, browserContextId) => {
    const t = await plain(name, browserContextId);
    await t.goto("/platform/login");
    const call = (method, path, body) => t.evaluate(`fetch(${JSON.stringify(path)}, { method: ${JSON.stringify(method)}, headers: { "Content-Type": "application/json" }${body ? `, body: ${JSON.stringify(JSON.stringify(body))}` : ""} }).then((r) => r.status)`);
    await call("GET", "/api/v1/auth/csrf");
    const login = await call("POST", "/api/v1/auth/login", { email: PLATFORM_EMAIL, password: PLATFORM_PASSWORD });
    if (login !== 200) throw new Error(`[${name}] platform sign-in failed: ${login}`);
    const act = await call("POST", `/api/v1/environments/${springEnv.id}/activate`, {});
    if (act !== 200) throw new Error(`[${name}] activating the environment failed: ${act}`);
    return t;
  };
}
let tab = await openTab("main");
const evaluate = (expression) => tab.evaluate(expression);
const goto = (path) => tab.goto(path);
const exists = (sel) => evaluate(`!!document.querySelector(${JSON.stringify(sel)})`);
const waitSel = (sel, ms = 15_000) => waitFor(() => exists(sel), ms, sel);
const click = (sel) => evaluate(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) throw new Error("missing " + ${JSON.stringify(sel)}); el.click(); return true; })()`);
const clickText = (tag, re) => evaluate(`(() => { const el = [...document.querySelectorAll(${JSON.stringify(tag)})].find((e) => ${re}.test(e.textContent.trim())); if (!el) throw new Error(${JSON.stringify(`no ${tag} matching ${re}`)}); el.click(); return true; })()`);
const dblclick = (sel) => evaluate(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) throw new Error("missing " + ${JSON.stringify(sel)}); el.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); return true; })()`);
/** Sets a React-controlled input/textarea/select value. */
const fill = (sel, value) =>
  evaluate(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) throw new Error("missing " + ${JSON.stringify(sel)});
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value").set.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? "change" : "input", { bubbles: true })); return true; })()`);
const api = (path, init = {}) => evaluate(`fetch(${JSON.stringify(path)}, { headers: { "Content-Type": "application/json" }, ...${JSON.stringify(init)} }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }))`);
const openApp = async (title) => {
  await dblclick(`button[title=${JSON.stringify(title)}]`);
  await sleep(2000);
};

const results = [];
async function run(name, fn) {
  step = name;
  try {
    const note = await fn();
    results.push({ name, ok: true, note: note ?? "" });
  } catch (err) {
    results.push({ name, ok: false, note: err.message });
  }
}

// ---- the walk-through -----------------------------------------------------------------
await run("login page", async () => {
  await goto("/login");
  const r = await api("/api/auth/login", { method: "POST", body: JSON.stringify({ username: ADMIN_USER, password: adminPassword }) });
  if (r.status !== 200) throw new Error(`admin sign-in failed: ${r.status}`);
});

await run("session results pages", async () => {
  const r = await api("/api/simulation/sessions");
  const list = r.body?.sessions ?? r.body ?? [];
  const ended = (Array.isArray(list) ? list : []).filter((s) => s.status === "ENDED");
  const pick = [ended.find((s) => s.code === "SIM-20261111-57DB74") ?? null, ...ended.slice(0, 3)].filter(Boolean);
  if (!pick.length) return "no ended sessions in this database";
  for (const s of [...new Map(pick.map((s) => [s.id, s])).values()]) {
    await goto(`/session/${s.id}`);
    await goto(`/session/${s.id}/details`);
  }
  return `${pick.length} session(s): ${pick.map((s) => s.code ?? s.id).join(", ")}`;
});

await run("desktop", async () => {
  await goto("/desktop");
  await waitSel('button[title="Service Desk"]');
  // A workload picker may be open when no session is running: leave it.
  await evaluate(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })), true`);
});

await run("product branding: title, description, icon", async () => {
  // The product's name is fixed; the simulated organization (here the developer environment's) is separate.
  const title = await evaluate("document.title");
  if (title !== "Enterprise IT Simulator") throw new Error(`browser title is "${title}"`);
  const description = await evaluate(`document.querySelector('meta[name="description"]')?.content ?? ""`);
  if (!/^An interactive enterprise IT training platform/.test(description)) throw new Error(`description is "${description}"`);
  const icon = await evaluate(`document.querySelector('link[rel="icon"]')?.getAttribute("href") ?? ""`);
  if (!/icon\.svg/.test(icon)) throw new Error(`icon link is "${icon}"`);
  if (/IT Help Desk Simulator/.test(await evaluate("document.body.innerText"))) throw new Error("the old product name is still shown");
  return `${title}; icon ${icon.split("?")[0]}`;
});

await run("onboarding: auto-assign, autofill, cancel releases", async () => {
  await openApp("Employee Directory");
  await clickText("button", /Onboard new hire/);
  await waitSel('[data-testid="auto-assign-laptop"]');
  await click('[data-testid="auto-assign-laptop"]');
  await waitFor(() => evaluate(`!!document.querySelector('[data-testid="reserved-computer"]') || /No .*available|no eligible/i.test(document.querySelector('[data-testid="computer-message"]')?.textContent ?? "")`), 15_000, "a reservation or a no-inventory message");
  const tag = await evaluate(`document.querySelector('[data-testid="reserved-asset-tag"]')?.textContent ?? null`);
  if (!tag) return `no eligible laptop: ${await evaluate(`document.querySelector('[data-testid="computer-message"]')?.textContent`)}`;
  await click('[data-testid="autofill-hostname"]').catch(() => null);
  await sleep(1200);
  const hostname = await evaluate(`document.querySelector('[data-testid="onboarding-hostname"]')?.value ?? ""`);
  // The environment's own computer-name prefix: a fresh Spring environment is Northstar (NST), the developer data MRTA.
  const devices = await api("/api/devices");
  const names = (Array.isArray(devices.body) ? devices.body : devices.body?.devices ?? []).map((d) => d.hostname).filter(Boolean);
  const counts = names.reduce((m, h) => m.set(h.split("-")[0], (m.get(h.split("-")[0]) ?? 0) + 1), new Map());
  const prefix = process.env.SMOKE_HOST_PREFIX ?? [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  if (!prefix) throw new Error("couldn't determine the environment's computer-name prefix");
  if (!new RegExp(`^${prefix}-(LT|DT)\\d{4}$`).test(hostname)) throw new Error(`unexpected hostname "${hostname}" (expected ${prefix}-…)`);
  await clickText("button", /^Cancel$/);
  await sleep(1500);
  const avail = await api("/api/onboarding/computers");
  const reserved = JSON.stringify(avail.body ?? {}).includes(tag) && /reserved/i.test(JSON.stringify(avail.body ?? {}));
  return `reserved ${tag} as ${hostname}; cancelled${reserved ? " (still listed as reserved!)" : ""}`;
});

await run("admin control panel", async () => {
  await openApp("Administrator Control Panel");
  await waitSel('[aria-label^="Disable "], [aria-label^="Reactivate "]', 10_000);
  // Open the permanent-delete impact summary for the technician login, then cancel.
  await click('[aria-label="Permanently delete tech"], [title="Permanently delete tech"]');
  await waitSel('[data-testid="permanent-delete"]');
  const summary = await waitFor(() => evaluate(`(document.querySelector('[data-testid="delete-summary"]') ?? document.querySelector('[data-testid="permanent-delete"]')).innerText.match(/Deleting this account.*/)?.[0]`), 10_000, "impact summary");
  await clickText('[data-testid="permanent-delete"] button', /^Cancel$/);
  await sleep(500);
  if (await exists('[data-testid="permanent-delete"]')) throw new Error("modal didn't close on Cancel");
  await clickText("button", /Portal accounts/i).catch(() => null);
  await sleep(1500);
  return `impact summary shown, then cancelled: "${summary.slice(0, 120)}"`;
});

await run("service desk ticket", async () => {
  await openApp("Service Desk");
  await waitFor(() => evaluate(`[...document.querySelectorAll("tr, button, div")].some((e) => /^(INC|REQ)\\d+/.test(e.textContent.trim()))`), 10_000, "ticket list");
  await evaluate(`(() => { const row = [...document.querySelectorAll("tr")].find((e) => /(INC|REQ)\\d+/.test(e.textContent)); row?.click(); return true; })()`);
  await sleep(2500);
});

await run("remote desktop", async () => {
  await openApp("Remote Desktop Connection");
  await sleep(1500);
});

await run("network monitoring", async () => {
  await openApp("Network Monitoring");
  await waitFor(() => evaluate(`/Unacknowledged alarms/i.test(document.body.innerText) && /\\bUp\\b/i.test(document.body.innerText) && /\\bDown\\b/i.test(document.body.innerText) && /\\bPaused\\b/i.test(document.body.innerText)`), 15_000, "status counts");
  await clickText("[role=tab]", /^topology$/i);
  await waitFor(() => evaluate(`!!document.querySelector("svg circle, svg rect")`), 10_000, "topology map");
  await clickText("[role=tab]", /^Alerts/);
  await sleep(1000);
  const dash = await api("/api/monitoring");
  if (dash.status !== 200) throw new Error(`dashboard ${dash.status}`);
  const t = dash.body?.totals ?? {};
  return `${t.devices} devices, ${t.sensors} sensors: ${t.up} up, ${t.down} down, ${t.warning} warning`;
});

await run("file server manager", async () => {
  await openApp("File Server Manager");
  const servers = await api("/api/file-servers");
  if (servers.status !== 200) throw new Error(`file servers ${servers.status}`);
  const name = (servers.body?.servers ?? [])[0]?.name;
  if (!name) throw new Error("no file server listed");
  await waitFor(() => evaluate(`document.body.innerText.includes(${JSON.stringify(name)})`), 10_000, "server list");
  await clickText("button", new RegExp(`^${name}`));
  await waitFor(() => evaluate(`/Transportation/.test(document.body.innerText)`), 10_000, "shares table");
  return `${name}: shares listed`;
});

let employeeLogin = null;
await run("create portal account (on the copy)", async () => {
  const emps = await api("/api/employees?status=ACTIVE");
  const list = emps.body?.employees ?? emps.body ?? [];
  const accounts = await api("/api/admin/portal-accounts");
  const taken = new Set((accounts.body?.accounts ?? []).map((a) => a.employee?.id));
  const staff = new Set(((await api("/api/operators")).body?.operators ?? []).map((o) => o.username));
  const password = "Smoke#Portal2026";
  const finalPassword = "Smoke#Portal2026b";
  for (const e of list) {
    if (taken.has(e.id) || staff.has(e.username) || e.employmentStatus !== "ACTIVE" || !e.adEnabled) continue;
    const r = await api("/api/admin/portal-accounts", { method: "POST", body: JSON.stringify({ employeeId: e.id, password }) });
    if (r.status === 201) {
      employeeLogin = { username: r.body.account.username ?? e.username, password, finalPassword };
      return employeeLogin.username;
    }
  }
  throw new Error("couldn't create a portal account");
});

await run("portal: submit, preview, view ticket", async () => {
  if (!employeeLogin) throw new Error("no portal login");
  // Sign out and leave the desktop at once, as the UI's sign-out does (/login redirects a signed-in user back to the
  // desktop): its open windows would otherwise keep polling staff routes as the employee who signs in next.
  await api("/api/auth/logout", { method: "POST" });
  await goto("/login");
  const r = await api("/api/auth/login", { method: "POST", body: JSON.stringify({ username: employeeLogin.username, password: employeeLogin.password }) });
  if (r.status !== 200) throw new Error(`portal sign-in failed: ${r.status} ${JSON.stringify(r.body)}`);
  // A new portal account must change its initial password first.
  const changed = await api("/api/portal/password", { method: "POST", body: JSON.stringify({ currentPassword: employeeLogin.password, newPassword: employeeLogin.finalPassword }) });
  if (changed.status !== 200) throw new Error(`password change failed: ${changed.status} ${JSON.stringify(changed.body)}`);
  const again = await api("/api/auth/login", { method: "POST", body: JSON.stringify({ username: employeeLogin.username, password: employeeLogin.finalPassword }) });
  if (again.status !== 200) throw new Error(`portal sign-in after change failed: ${again.status}`);
  await goto("/portal");
  await waitFor(() => evaluate(`/New request/i.test(document.body.innerText)`), 10_000, "portal home");
  await clickText("button", /New request/i);
  await waitSel('[data-testid="portal-new"]');
  await fill('[data-testid="portal-new"] input', "My printer is not printing anything");
  await fill('[data-testid="portal-new"] textarea', "Nothing comes out of the printer when I print from Word.");
  await waitSel('[data-testid="portal-match"]', 5000);
  const preview = await evaluate(`document.querySelector('[data-testid="portal-match"]').innerText`);
  await clickText("button", /Submit request/);
  await waitSel('[data-testid="portal-ticket"]', 15_000).catch(async () => {
    await clickText("button, a, li, div", /^(INC|REQ)\d+/);
    await waitSel('[data-testid="portal-ticket"]');
  });
  await sleep(6000); // one status poll
  const tracking = await evaluate(`document.querySelector('[data-testid="portal-tracking"]')?.innerText ?? ""`);
  return `preview: "${preview.split("\n")[0]}"; tracking: "${tracking}"`;
});

await run("portal: my files and shared drive access request form", async () => {
  await goto("/portal");
  await clickText("button", /^My files$/);
  await waitSel('[data-testid="file-explorer"]', 15_000);
  await waitFor(() => evaluate(`/This PC/.test(document.querySelector('[data-testid="file-explorer"]').innerText)`), 10_000, "This PC");
  await goto("/portal");
  // The portal renders its buttons once its data has loaded: wait for this one rather than assume 1.5 s was enough.
  await waitFor(() => evaluate(`[...document.querySelectorAll("button")].some((e) => /^Request shared drive access$/.test(e.textContent.trim()))`), 15_000, "the access request button");
  await clickText("button", /^Request shared drive access$/);
  await waitSel('[data-testid="access-request-form"]', 10_000);
  const options = await waitFor(() => evaluate(`(() => { const n = document.querySelectorAll('[data-testid="access-request-form"] select option').length; return n > 1 ? n : null; })()`), 15_000, "share list");
  const full = await evaluate(`/Full Control/.test(document.querySelector('[data-testid="access-request-form"]').innerText) && !document.querySelector('[data-testid="access-request-form"] input[value="FULL_CONTROL"]')`);
  if (!full) throw new Error("Full Control should be explained and not offered");
  return `${options - 1} shares offered; Read/Modify only`;
});

// ---- Live Technician Activity + Automated Support (acceptance walk-through) -----------
// Employee and administrator use separate browser contexts (separate cookies), like two
// people on two computers. Two employee tabs share a context, like one person with two tabs.
// Every check reads through the API as the administrator (live.admin), so the same steps run on either backend.
const live = {};
const tabIn = async (t, expr) => t.evaluate(expr);
const apiIn = (t, path, init = {}) => t.evaluate(`fetch(${JSON.stringify(path)}, { headers: { "Content-Type": "application/json" }, ...${JSON.stringify(init)} }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }))`);
const timelineIn = (t) =>
  t.evaluate(`(() => { const stage = document.querySelector('[data-testid="live-stage"]')?.dataset.stage ?? null;
    const ids = [...document.querySelectorAll('[data-testid="live-event"]')].map((e) => Number(e.dataset.eventId));
    const cats = [...document.querySelectorAll('[data-testid="live-event"]')].map((e) => e.dataset.category);
    const texts = [...document.querySelectorAll('[data-testid="live-event"]')].map((e) => e.innerText.replace(/\\s+/g, " "));
    const banner = document.querySelector('[data-testid="automation-banner"]')?.innerText ?? null;
    const conn = document.querySelector('[data-testid="live-connection"]')?.dataset.state ?? null;
    return { stage, ids, cats, texts, banner, conn }; })()`);
async function openPortalTicket(t, number) {
  await t.goto("/portal");
  await waitFor(() => tabIn(t, `/My requests/.test(document.body.innerText)`), 15_000, "portal home");
  await tabIn(t, `(() => { const box = [...document.querySelectorAll('label')].find((l) => /Show resolved/.test(l.textContent))?.querySelector('input'); if (box && !box.checked) box.click(); return true; })()`);
  await sleep(300);
  await waitFor(() => tabIn(t, `[...document.querySelectorAll('[data-testid="portal-tickets"] button')].some((b) => b.textContent.includes(${JSON.stringify(number)}))`), 10_000, `ticket ${number} in the list`);
  await tabIn(t, `[...document.querySelectorAll('[data-testid="portal-tickets"] button')].find((b) => b.textContent.includes(${JSON.stringify(number)})).click(), true`);
  await waitFor(() => tabIn(t, `!!document.querySelector('[data-testid="live-stage"]') && document.querySelectorAll('[data-testid="live-event"]').length > 0`), 15_000, "live activity loaded");
}
async function submitPortalRequest(t, { category, summary, details, deviceId }) {
  await t.goto("/portal");
  await waitFor(() => tabIn(t, `/New request/.test(document.body.innerText)`), 15_000, "portal home");
  await tabIn(t, `[...document.querySelectorAll("button")].find((b) => /New request/.test(b.textContent)).click(), true`);
  await waitFor(() => tabIn(t, `!!document.querySelector('[data-testid="portal-new"]')`), 10_000, "new request form");
  const setSel = (match, value) => tabIn(t, `(() => { const sel = [...document.querySelectorAll('[data-testid="portal-new"] select')].find((s) => [...s.options].some((o) => o.value === ${JSON.stringify(value)} || o.text === ${JSON.stringify(value)}));
    if (!sel) throw new Error("no select for ${match}"); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(sel, ${JSON.stringify(value)}); sel.dispatchEvent(new Event("change", { bubbles: true })); return true; })()`);
  await setSel("category", category);
  if (deviceId) await setSel("device", deviceId);
  const fillIn = (sel, v) => tabIn(t, `(() => { const el = document.querySelector(${JSON.stringify(sel)}); const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype; Object.getOwnPropertyDescriptor(proto, "value").set.call(el, ${JSON.stringify(v)}); el.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`);
  await fillIn('[data-testid="portal-new"] input', summary);
  await fillIn('[data-testid="portal-new"] textarea', details);
  // Wait for the topic preview, as a person would see it before submitting.
  await waitFor(() => tabIn(t, `!!document.querySelector('[data-testid="portal-match"]')`), 10_000, "topic preview");
  live.lastPreview = await tabIn(t, `document.querySelector('[data-testid="portal-match"]').innerText`);
  await tabIn(t, `[...document.querySelectorAll("button")].find((b) => /Submit request/.test(b.textContent)).click(), true`);
  await waitFor(() => tabIn(t, `!!document.querySelector('[data-testid="portal-ticket"]')`), 15_000, "ticket page after submit");
  const me = await apiIn(t, "/api/portal/me");
  return me.body.tickets.find((x) => x.shortDescription === summary);
}

await run("live: separate admin and employee sign-ins", async () => {
  const { browserContextId: adminCtx } = await sendRaw("Target.createBrowserContext", {});
  const { browserContextId: empCtx } = await sendRaw("Target.createBrowserContext", {});
  live.empCtx = empCtx;
  live.admin = await openTab("admin", adminCtx);
  await live.admin.goto("/login");
  if ((await apiIn(live.admin, "/api/auth/login", { method: "POST", body: JSON.stringify({ username: ADMIN_USER, password: adminPassword }) })).status !== 200) throw new Error("admin sign-in failed");
  const get = async (path, key) => {
    const r = await apiIn(live.admin, path);
    if (r.status !== 200) throw new Error(`${path}: ${r.status}`);
    return r.body?.[key] ?? [];
  };
  // A free person: active and able to sign in, no portal login yet, not staff, not part of an open ticket, with an
  // online Windows laptop that no open ticket is about either.
  const staff = new Set((await get("/api/operators", "operators")).map((o) => o.employee?.id).filter(Boolean));
  const withPortal = new Set((await get("/api/admin/portal-accounts", "accounts")).map((a) => a.employee?.id).filter(Boolean));
  const open = (await get("/api/tickets", "tickets")).filter((t) => !t.archived && !["RESOLVED", "CLOSED"].includes(t.status));
  const busy = new Set(open.flatMap((t) => [t.requestingEmployeeId, t.affectedDeviceId, ...`${t.resolutionCheck ?? ""} ${t.scenarioDataJson ?? ""}`.match(/c[a-z0-9]{20,}/g) ?? []]).filter(Boolean));
  const laptops = (await get("/api/devices", "devices")).filter((d) => !d.retired && d.onlineStatus === "ONLINE" && d.deviceType === "WINDOWS_LAPTOP" && d.assignedEmployee);
  const candidates = (await get("/api/employees?status=ACTIVE", "employees"))
    .filter((e) => e.adEnabled && !e.adLockedOut && e.entraEnabled && !withPortal.has(e.id) && !staff.has(e.id) && !busy.has(e.id))
    .map((e) => ({ ...e, devices: laptops.filter((d) => d.assignedEmployee.id === e.id) }))
    .filter((e) => e.devices.length && e.devices.every((d) => !busy.has(d.id)))
    .sort((x, y) => (x.username < y.username ? -1 : x.username > y.username ? 1 : 0));
  const e = candidates[0];
  if (!e) throw new Error("no free employee with an online laptop in this database");
  live.employee = e;
  live.laptop = e.devices[0];
  const created = await apiIn(live.admin, "/api/admin/portal-accounts", { method: "POST", body: JSON.stringify({ employeeId: e.id, password: "Smoke#Live2026" }) });
  if (created.status !== 201) throw new Error(`portal account: ${created.status} ${JSON.stringify(created.body)}`);
  live.empA = await openTab("employee-A", empCtx);
  await live.empA.goto("/login");
  const login = (pw) => apiIn(live.empA, "/api/auth/login", { method: "POST", body: JSON.stringify({ username: e.username, password: pw }) });
  if ((await login("Smoke#Live2026")).status !== 200) throw new Error("employee sign-in failed");
  if ((await apiIn(live.empA, "/api/portal/password", { method: "POST", body: JSON.stringify({ currentPassword: "Smoke#Live2026", newPassword: "Smoke#Live2026b" }) })).status !== 200) throw new Error("password change failed");
  if ((await login("Smoke#Live2026b")).status !== 200) throw new Error("employee sign-in after change failed");
  return `${e.username} with ${live.laptop.hostname}`;
});

await run("live: employee submits a supported network ticket in the portal", async () => {
  const t = await submitPortalRequest(live.empA, { category: "Network", summary: "My laptop can't connect to the network", details: "It says not connected and no internet since this morning.", deviceId: live.laptop.id });
  if (!t) throw new Error("ticket not in the employee's list");
  live.ticket = t;
  const row = (await apiIn(live.admin, `/api/tickets/${t.id}`)).body?.ticket;
  if (row?.intakeMatch !== "SIMULATED_FAULT") {
    const note = (row?.comments ?? []).find((c) => c.authorName === "Portal Intake");
    throw new Error(`intake ${row?.intakeMatch}; preview "${live.lastPreview}"; note: ${note?.body}`);
  }
  live.navBefore = live.empA.navigations;
  return `${t.number}: ${row.scenarioId} → ${row.resolutionCheck.split(":")[0]}`;
});

await run("live: ticket is in the main Service Desk queue", async () => {
  const q = await apiIn(live.admin, "/api/tickets");
  const list = q.body?.tickets ?? q.body ?? [];
  if (!list.some((x) => x.id === live.ticket.id)) throw new Error("not in the Service Desk queue");
});

await run("live: second tab on the same ticket", async () => {
  live.empB = await openTab("employee-B", live.empCtx);
  await openPortalTicket(live.empB, live.ticket.number);
  live.navB = live.empB.navigations;
});

await run("live: updates stream in without a page refresh until Resolved", async () => {
  const stages = new Set();
  let maxEvents = 0;
  let firstCount = null;
  await waitFor(async () => {
    const a = await timelineIn(live.empA);
    stages.add(a.stage);
    firstCount ??= a.ids.length;
    maxEvents = Math.max(maxEvents, a.ids.length);
    return a.stage === "RESOLVED";
  }, 120_000, "the ticket to reach Resolved in the open page");
  const a = await timelineIn(live.empA);
  // Each stream polls every second: tab B converges on the same list within moments.
  const b = await waitFor(async () => {
    const x = await timelineIn(live.empB);
    return JSON.stringify(x.ids) === JSON.stringify(a.ids) ? x : null;
  }, 5_000, "tab B to show the same events").catch(async () => timelineIn(live.empB));
  if (live.empA.navigations !== live.navBefore || live.empB.navigations !== live.navB) throw new Error("a page navigated/reloaded");
  if (maxEvents <= firstCount) throw new Error("no new events arrived");
  const want = ["TICKET_ASSIGNED", "INVESTIGATION_STARTED", "DIAGNOSTIC_PERFORMED", "ISSUE_IDENTIFIED", "CORRECTIVE_ACTION_STARTED", "CORRECTIVE_ACTION_COMPLETED", "VERIFICATION_STARTED", "VERIFICATION_PASSED", "TICKET_RESOLVED"];
  let i = 0;
  for (const c of a.cats) if (c === want[i]) i++;
  if (i !== want.length) throw new Error(`events out of order or missing: ${a.cats.join(",")}`);
  if (new Set(a.ids).size !== a.ids.length) throw new Error("duplicate events");
  // Tab B joined later and got history + live events: both tabs show the same, in the same order.
  if (JSON.stringify(a.ids) !== JSON.stringify(b.ids)) throw new Error(`tabs differ: A=${a.ids} B=${b.ids}`);
  live.idsResolved = a.ids;
  live.stagesSeen = [...stages];
  return `stages seen live: ${[...stages].join(" → ")}; ${a.ids.length} events, identical in both tabs; ${firstCount}→${a.ids.length} without reload`;
});

await run("live: real fault fixed, validator passed, factual notes saved", async () => {
  const r = await apiIn(live.admin, `/api/tickets/${live.ticket.id}`);
  const t = r.body.ticket;
  if (t.status !== "RESOLVED") throw new Error(`status ${t.status}`);
  if (t.resolvedByType !== "AUTOMATION" || t.correctiveActionByName !== "Automated Support") throw new Error(`attribution ${t.resolvedByType}/${t.correctiveActionByName}`);
  if (!r.body.resolutionPreview?.ok) throw new Error("validator does not pass");
  if (!/Found: .+\nAction taken: .+\nVerification: automated validation passed/.test(t.resolutionNotes ?? "")) throw new Error(`notes: ${t.resolutionNotes}`);
  // The latest audit entries: what Automated Support did since the ticket was created.
  const since = Date.parse(live.ticket.createdAt);
  const ops = ((await apiIn(live.admin, "/api/audit")).body?.events ?? [])
    .filter((a) => a.actorName === "Automated Support" && Date.parse(a.timestamp) >= since && ["DEVICE_NETWORK_ADAPTER", "DEVICE_DNS_CHANGE", "DEVICE_IP_CONFIG", "REMOTE_SESSION_CONNECT"].includes(a.action))
    .reverse();
  if (!ops.some((o) => o.action !== "REMOTE_SESSION_CONNECT")) throw new Error(`no corrective action by Automated Support: ${ops.map((o) => o.action).join(", ")}`);
  const device = (await apiIn(live.admin, `/api/devices/${live.laptop.id}`)).body?.device;
  if (device.onlineStatus !== "ONLINE") throw new Error("device still offline");
  return `${ops.map((o) => o.action).join(", ")}; ${live.laptop.hostname} ONLINE; notes: "${t.resolutionNotes.split("\n")[1].slice(0, 90)}"`;
});

await run("live: refresh keeps the full history (no duplicates)", async () => {
  await live.empA.reload();
  await openPortalTicket(live.empA, live.ticket.number);
  await waitFor(async () => (await timelineIn(live.empA)).ids.length >= live.idsResolved.length, 10_000, "history after refresh").catch(async (err) => {
    const x = await timelineIn(live.empA);
    throw new Error(`${err.message}: had ${live.idsResolved.join(",")}; now ${x.ids.join(",")} stage=${x.stage} conn=${x.conn}`);
  });
  const after = await timelineIn(live.empA);
  if (new Set(after.ids).size !== after.ids.length) throw new Error("duplicates after refresh");
  if (!live.idsResolved.every((id) => after.ids.includes(id))) throw new Error("history lost after refresh");
  live.navB = live.empB.navigations;
});

await run("live: closes automatically after 60 seconds (seen live)", async () => {
  // The stage follows the ticket's status; the Ticket Closed event is projected from it a moment later. Both arrive live.
  await waitFor(async () => {
    const b = await timelineIn(live.empB);
    return b.stage === "CLOSED" && b.cats.at(-1) === "TICKET_CLOSED";
  }, 90_000, "Closed, with its event, in the open tab");
  if (live.empB.navigations !== live.navB) throw new Error("tab B navigated");
  const b = await timelineIn(live.empB);
  if (b.cats.at(-1) !== "TICKET_CLOSED") throw new Error(`last event ${b.cats.at(-1)}`);
  return `${b.ids.length} events; last: ${b.texts.at(-1).slice(0, 80)}`;
});

await run("live: completed ticket's activity history is reviewable", async () => {
  const fresh = await openTab("employee-C", live.empCtx);
  await openPortalTicket(fresh, live.ticket.number);
  const c = await timelineIn(fresh);
  if (c.stage !== "CLOSED" || c.cats[0] !== "TICKET_CREATED" || c.cats.at(-1) !== "TICKET_CLOSED") throw new Error(`${c.stage} ${c.cats.join(",")}`);
  await fresh.close();
  return `${c.ids.length} events from "${c.texts[0].slice(0, 50)}" to "${c.texts.at(-1).slice(0, 50)}"`;
});

await run("live: an unsupported issue stays open for a technician", async () => {
  const t = await submitPortalRequest(live.empA, { category: "Other", summary: "The coffee machine on floor 3 leaks", details: "Water all over the kitchen counter." });
  await sleep(12_000); // well over several automation ticks
  const a = await timelineIn(live.empA);
  const row = (await apiIn(live.admin, `/api/tickets/${t.id}`)).body?.ticket;
  const run = (await apiIn(live.admin, `/api/tickets/${t.id}/automation`)).body?.automation;
  if (row?.status !== "NEW" || row.assignedTechnicianId || run) throw new Error(`status ${row?.status}, run ${run?.status}`);
  if (a.stage !== "WAITING" || !a.texts.some((x) => /needs a technician/.test(x))) throw new Error(`stage ${a.stage}: ${a.texts.join(" | ")}`);
  live.manualTicket = t;
  return `${t.number}: ${row.intakeMatch}, stage ${a.stage}`;
});

await run("live: Service Desk shows the activity panel", async () => {
  await live.admin.goto("/desktop");
  // Open the still-open manual ticket in the Service Desk app and watch its activity panel render.
  await live.admin.evaluate(`document.querySelector('button[title="Service Desk"]').dispatchEvent(new MouseEvent("dblclick", { bubbles: true })), true`);
  await waitFor(() => live.admin.evaluate(`[...document.querySelectorAll("tr")].some((r) => r.textContent.includes(${JSON.stringify(live.manualTicket.number)}))`), 15_000, "manual ticket in the queue UI");
  await live.admin.evaluate(`[...document.querySelectorAll("tr")].find((r) => r.textContent.includes(${JSON.stringify(live.manualTicket.number)})).click(), true`);
  await waitFor(() => live.admin.evaluate(`document.querySelectorAll('[data-testid="live-activity"] [data-testid="live-event"]').length >= 2`), 15_000, "staff activity panel");
  const r = await apiIn(live.admin, `/api/tickets/${live.ticket.id}/activity`);
  if (!r.body?.events?.length || !r.body.events.some((e) => e.detail)) throw new Error("no staff timeline with detail");
  return `${r.body.events.length} events (${r.body.events.filter((e) => e.visibility === "INTERNAL").length} internal); run ${r.body.automation?.status}`;
});

// ---- platform page (spring only): snapshots, environments and the account, through the UI ----
if (SPRING) {
  const plat = {};
  const pe = (expr) => plat.tab.evaluate(expr);
  const pExists = (sel) => pe(`!!document.querySelector(${JSON.stringify(sel)})`);
  const pText = () => pe("document.body.innerText");
  const pClick = (sel) => pe(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) throw new Error("missing " + ${JSON.stringify(sel)}); el.click(); return true; })()`);
  const pClickText = (re) => pe(`(() => { const el = [...document.querySelectorAll("button")].find((e) => ${re}.test(e.textContent.trim()) && !e.disabled); if (!el) throw new Error("no enabled button " + ${JSON.stringify(String(re))}); el.click(); return true; })()`);
  const pFill = (sel, value) =>
    pe(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) throw new Error("missing " + ${JSON.stringify(sel)});
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, ${JSON.stringify(value)});
      el.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`);
  const pApi = (path, init = {}) => pe(`fetch(${JSON.stringify(path)}, { headers: { "Content-Type": "application/json" }, ...${JSON.stringify(init)} }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }))`);
  const snap = (name) => `li[data-snapshot-name=${JSON.stringify(name)}]`;
  const marker = `Smoke snapshot marker ${Date.now()}`;

  // Only the platform tab from here on: the simulator tabs would keep polling an environment that is restored and deleted.
  for (const t of [tab, live.admin, live.empA, live.empB]) await t?.close().catch(() => undefined);
  await sleep(1000);

  await run("platform: save and rename a snapshot in the browser", async () => {
    plat.tab = await openTab("platform");
    await plat.tab.goto("/platform");
    await waitFor(() => pExists('input[aria-label="Snapshot name"]'), 20_000, "the snapshot form");
    await pFill('input[aria-label="Snapshot name"]', "Smoke before change");
    await pFill('input[aria-label="Snapshot description"]', "Taken by the browser smoke");
    await pClickText(/^Save snapshot$/);
    await waitFor(() => pExists(snap("Smoke before change")), 60_000, "the saved snapshot in the list");
    if (!/1 of 5 saved/.test(await pText())) throw new Error("quota counter didn't update");
    await pClick('button[aria-label="Rename Smoke before change"]');
    await waitFor(() => pExists('input[aria-label="New snapshot name"]'), 5000, "the rename form");
    await pFill('input[aria-label="New snapshot name"]', "Smoke checkpoint");
    await pClickText(/^Save$/);
    await waitFor(() => pExists(snap("Smoke checkpoint")), 15_000, "the renamed snapshot");
    if (await pExists(snap("Smoke before change"))) throw new Error("old name still listed");
    return "saved (1 of 5), renamed inline to \"Smoke checkpoint\"";
  });

  await run("platform: restore a snapshot in the browser brings the earlier state back", async () => {
    // A change after the snapshot, made as the simulated administrator.
    if ((await pApi("/api/auth/login", { method: "POST", body: JSON.stringify({ username: ADMIN_USER, password: adminPassword }) })).status !== 200) throw new Error("simulated sign-in");
    const emp = (await pApi("/api/employees?status=ACTIVE")).body.employees[0].id;
    const made = await pApi("/api/tickets", { method: "POST", body: JSON.stringify({ type: "REQ", shortDescription: marker, description: "made after the snapshot", category: "Hardware", priority: "P4", impact: "Low", urgency: "Low", requestingEmployeeId: emp }) });
    if (made.status !== 201) throw new Error(`marker ticket: ${made.status}`);
    await plat.tab.reload();
    await waitFor(() => pExists(snap("Smoke checkpoint")), 15_000, "the snapshot list");
    await pe(`(() => { [...document.querySelector(${JSON.stringify(snap("Smoke checkpoint"))}).querySelectorAll("button")].find((b) => /^Restore$/.test(b.textContent.trim())).click(); return true; })()`);
    await waitFor(() => pExists('[role="alertdialog"][aria-label="Restore snapshot"]'), 5000, "the restore confirmation");
    await pClickText(/^Restore snapshot$/);
    await waitFor(async () => /Restored "Smoke checkpoint"/.test(await pText()), 120_000, "the restore to finish");
    await waitFor(async () => /automatic/.test(await pText()), 10_000, "the safety snapshot in the list");
    // The restore ended simulated sign-ins; after signing in again the change is gone.
    expectError(/status of 401 .*\/api\/tickets\?status=ALL$/);
    const before = (await pApi("/api/tickets?status=ALL")).status;
    if (before !== 401) throw new Error(`simulated session survived the restore (${before})`);
    await pApi("/api/auth/login", { method: "POST", body: JSON.stringify({ username: ADMIN_USER, password: adminPassword }) });
    const tickets = (await pApi("/api/tickets?status=ALL")).body.tickets;
    if (tickets.some((t) => t.shortDescription === marker)) throw new Error("the post-snapshot ticket survived the restore");
    return "confirmed inline; simulated sign-ins ended; post-snapshot ticket gone; safety snapshot listed";
  });

  await run("platform: delete snapshots in the browser", async () => {
    for (const name of ["Smoke checkpoint"]) {
      await pClick(`button[aria-label=${JSON.stringify(`Delete ${name}`)}]`);
      await waitFor(() => pExists('[role="alertdialog"][aria-label="Delete snapshot"]'), 5000, "the delete confirmation");
      await pClickText(/^Delete snapshot$/);
      await waitFor(async () => !(await pExists(snap(name))), 15_000, `${name} to disappear`);
    }
    if (!/0 of 5 saved/.test(await pText())) throw new Error("quota counter didn't go back to 0");
    const left = (await pApi(`/api/v1/environments/${springEnv.id}/snapshots`)).body;
    if (left.some((x) => x.kind === "MANUAL")) throw new Error("manual snapshot still stored");
    return `deleted; ${left.length} automatic safety snapshot kept`;
  });

  await run("platform: customize the organization in the browser (preview, apply, safety snapshot)", async () => {
    await pClickText(/^Customize$/);
    await waitFor(() => pExists('input[aria-label="Computer-name prefix"]'), 10_000, "the customization form");
    const identity = { "Organization name": "Smoke Test Services", "Short name": "SMK", "Mail domain": "smoke.example", "Active Directory domain": "corp.smoke.example",
      "Computer-name prefix": "SMK", "Service Desk name": "SMK IT Service Desk", "Self-service portal name": "SMK IT Self-Service" };
    // An invalid prefix first: the preview lists the problem and offers no Apply.
    await pFill('input[aria-label="Computer-name prefix"]', "smk-bad");
    await pClickText(/^Preview changes$/);
    await waitFor(async () => /can.t be applied/.test(await pText()), 30_000, "the conflicts");
    if (await pe(`[...document.querySelectorAll("button")].some((b) => /^Apply/.test(b.textContent.trim()))`)) throw new Error("Apply offered despite conflicts");
    for (const [label, value] of Object.entries(identity)) await pFill(`input[aria-label=${JSON.stringify(label)}]`, value);
    await pClickText(/^Preview changes$/);
    await waitFor(async () => /No conflicts\. \d+ field change/.test(await pText()), 30_000, "the preview");
    const planned = Number(/No conflicts\. (\d+) field change/.exec(await pText())[1]);
    await pClickText(/^Apply/);
    await waitFor(() => pExists('[role="alertdialog"][aria-label="Rename organization"]'), 5000, "the apply confirmation");
    await pClickText(/^Rename organization$/);
    await waitFor(async () => /Renamed to Smoke Test Services/.test(await pText()), 120_000, "the rename to finish");
    await waitFor(async () => /Before renaming to Smoke Test Services/.test(await pText()), 15_000, "the safety snapshot in the list");
    const org = (await pApi(`/api/v1/environments/${springEnv.id}/organization`)).body;
    if (org.hostnamePrefix !== "SMK" || org.emailDomain !== "smoke.example") throw new Error(`organization not renamed: ${JSON.stringify(org)}`);
    // Simulated sign-ins ended; signed in again, the simulated organization uses the new names.
    if ((await pApi("/api/auth/login", { method: "POST", body: JSON.stringify({ username: ADMIN_USER, password: adminPassword }) })).status !== 200) throw new Error("simulated sign-in");
    const devices = (await pApi("/api/devices")).body.devices ?? [];
    if (!devices.length || devices.some((d) => /^MRTA-/i.test(d.hostname))) throw new Error("computers still under the old prefix");
    return `${planned} field changes previewed and applied; ${devices.length} computers now SMK-…; safety snapshot listed`;
  });

  await run("platform: environment limit, delete and create in the browser", async () => {
    expectError(/status of 409 .*\/api\/v1\/environments$/);
    await pFill('input[aria-label="New environment name"]', "Smoke second");
    await pClickText(/^Create$/);
    await waitFor(async () => /maximum number of environments/.test(await pText()), 10_000, "the limit message");
    await pClickText(/^Delete environment$/);
    await waitFor(() => pExists('input[aria-label="Type the environment name to confirm"]'), 5000, "the delete confirmation");
    const disabled = await pe(`[...document.querySelectorAll("button")].find((b) => /^Delete permanently$/.test(b.textContent.trim())).disabled`);
    if (!disabled) throw new Error("delete enabled before the name was typed");
    await pFill('input[aria-label="Type the environment name to confirm"]', springEnv.name);
    await pClickText(/^Delete permanently$/);
    await waitFor(async () => /You have no training environment yet/.test(await pText()), 120_000, "the environment to be deleted");
    await pFill('input[aria-label="New environment name"]', "Smoke recreated");
    await pClickText(/^Create$/);
    await waitFor(async () => /READY/.test(await pText()) && /Smoke recreated/.test(await pText()), 300_000, "the new environment to be READY");
    const envs = (await pApi("/api/v1/environments")).body;
    springEnv = envs.find((e) => e.name === "Smoke recreated"); // what the end-of-run cleanup deletes
    return "limit message shown; deleted after typing its name; new environment provisioned to READY";
  });

  await run("platform: change the platform password in the browser", async () => {
    const change = async (from, to) => {
      await pClickText(/^Change password$/);
      await waitFor(() => pExists('input[aria-label="Current password"]'), 5000, "the password form");
      await pFill('input[aria-label="Current password"]', from);
      await pFill('input[aria-label="New password"]', to);
      await pFill('input[aria-label="Confirm new password"]', to);
      await pClickText(/^Change password$/);
      await waitFor(async () => /platform password was changed/.test(await pText()), 15_000, "the confirmation");
    };
    await change(PLATFORM_PASSWORD, `${PLATFORM_PASSWORD} two`);
    expectError(/status of 401 .*\/api\/v1\/auth\/login$/);
    const old = await pApi("/api/v1/auth/login", { method: "POST", body: JSON.stringify({ email: PLATFORM_EMAIL, password: PLATFORM_PASSWORD }) });
    if (old.status !== 401) throw new Error(`old password still works (${old.status})`);
    await plat.tab.goto("/platform/login");
    await pApi("/api/v1/auth/csrf");
    if ((await pApi("/api/v1/auth/login", { method: "POST", body: JSON.stringify({ email: PLATFORM_EMAIL, password: `${PLATFORM_PASSWORD} two` }) })).status !== 200) throw new Error("new password refused");
    await plat.tab.goto("/platform");
    await waitFor(() => pExists('input[aria-label="New environment name"]'), 15_000, "the platform page");
    await change(`${PLATFORM_PASSWORD} two`, PLATFORM_PASSWORD); // back, for the next run
    return "changed; old password refused; new one accepted; changed back";
  });

  await run("platform: change the account's display name in the browser", async () => {
    await pClickText(/^Change name$/);
    await waitFor(() => pExists('input[aria-label="Your name"]'), 5000, "the name form");
    await pFill('input[aria-label="Your name"]', "Browser Smoke Renamed");
    await pClickText(/^Save name$/);
    await waitFor(async () => /Welcome, Browser Smoke Renamed/.test(await pText()), 15_000, "the new name on the page");
    const back = await pApi("/api/v1/account", { method: "PATCH", body: JSON.stringify({ displayName: "Browser Smoke" }) });
    if (back.status !== 200) throw new Error(`rename back: ${back.status}`);
    return "renamed; shown on the page; renamed back";
  });

  await run("platform: forgot password, emailed link, new password, sign in", async () => {
    await pApi("/api/v1/auth/logout", { method: "POST" });
    await plat.tab.goto("/platform/login");
    await waitFor(() => pExists('a[href="/platform/forgot-password"]'), 10_000, "the forgot-password link");
    await pClick('a[href="/platform/forgot-password"]');
    await waitFor(async () => /Forgot your password\?/.test(await pe('document.querySelector("h1")?.innerText ?? ""')), 10_000, "the forgot-password form");
    await pFill('input[type="email"]', PLATFORM_EMAIL);
    await pClickText(/^Send reset link$/);
    await waitFor(async () => /Check your email/.test(await pText()), 15_000, "the confirmation");
    // The browser (through the frontend server) can't read the outbox: it holds one-time links.
    expectError(/status of 404 .*\/api\/v1\/dev\/outbox/);
    const proxied = await pApi(`/api/v1/dev/outbox?to=${encodeURIComponent(PLATFORM_EMAIL)}`);
    if (proxied.status !== 404) throw new Error(`the outbox is reachable through the frontend (${proxied.status})`);
    // No SMTP in development: read the mail the way a developer does (direct loopback, or inside the container).
    const outbox = await readOutbox({ to: PLATFORM_EMAIL, backendUrl: SPRING_URL, project: process.env.MRTA_COMPOSE_PROJECT ?? "mrta" });
    const mail = outbox.find((m) => m.subject === "Reset your password");
    const link = /(\/platform\/reset-password\?token=[A-Za-z0-9_-]+)/.exec(mail?.body ?? "")?.[1];
    if (!link) throw new Error("no reset link in the outbox");
    await plat.tab.goto(link);
    await waitFor(() => pExists('input[aria-label="New password"]'), 10_000, "the reset form");
    await pFill('input[aria-label="New password"]', PLATFORM_PASSWORD); // the same one: the next run signs in with it
    await pFill('input[aria-label="Confirm new password"]', PLATFORM_PASSWORD);
    await pClickText(/^Set new password$/);
    await waitFor(async () => /Your password was changed/.test(await pText()), 15_000, "the sign-in page with the notice");
    // The link works once.
    await pApi("/api/v1/auth/csrf");
    expectError(/status of 400 .*\/api\/v1\/auth\/password-reset\/confirm$/);
    const token = link.split("token=")[1];
    const again = await pApi("/api/v1/auth/password-reset/confirm", { method: "POST", body: JSON.stringify({ token, newPassword: "another long password" }) });
    if (again.status !== 400) throw new Error(`the used link worked again (${again.status})`);
    await pFill('input[type="email"]', PLATFORM_EMAIL);
    await pFill('input[type="password"]', PLATFORM_PASSWORD);
    await pClickText(/^Sign in$/);
    await waitFor(() => pExists('input[aria-label="New environment name"]'), 20_000, "the platform page after signing in");
    return "link mailed (dev outbox), new password set, used link refused, signed in through the form";
  });

  await run("platform: administration is protected; an administrator manages accounts in the browser", async () => {
    if (/Platform administration/.test(await pText())) throw new Error("a trainee sees the administration link");
    expectError(/status of 404/);
    await plat.tab.goto("/platform/admin");
    if (await pExists('table[aria-label="Accounts"]')) throw new Error("a trainee opened the administration page");
    // A throwaway account for the administrator to manage, registered over the API and reused by later runs (an ordinary
    // trainee: the inactivity policy removes it a week after the last run).
    const TARGET = "browser-smoke-target@example.test";
    {
      const jar = new Map();
      const call = async (method, path, body) => {
        const headers = { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; "), "content-type": "application/json" };
        if (jar.has("XSRF-TOKEN")) headers["x-xsrf-token"] = decodeURIComponent(jar.get("XSRF-TOKEN"));
        const r = await fetch(BASE + path, { method, headers, body: body ? JSON.stringify(body) : undefined, redirect: "manual" });
        for (const c of r.headers.getSetCookie()) { const kv = c.split(";")[0]; jar.set(kv.slice(0, kv.indexOf("=")), kv.slice(kv.indexOf("=") + 1)); }
        return r.status;
      };
      await call("GET", "/api/v1/auth/csrf");
      const reg = await call("POST", "/api/v1/auth/register", { email: TARGET, displayName: "Smoke Target", password: "smoke target password 1" });
      if (reg !== 201 && reg !== 409) throw new Error(`couldn't register the account to manage (${reg})`);
    }
    // First-administrator bootstrap, as on a server (the smoke account is a throwaway; demoted again below).
    const grant = spawnSync(join(ROOT, "scripts/migration/run-tool.sh"), ["grant-platform-admin", `--mrta.admin.email=${PLATFORM_EMAIL}`], { encoding: "utf8" });
    if (grant.status !== 0) throw new Error(`grant-platform-admin failed: ${(grant.stdout + grant.stderr).slice(-500)}`);
    try {
      await sleep(11_000); // the session picks up the new role within 10 seconds
      await plat.tab.goto("/platform");
      await waitFor(async () => /Platform administration/.test(await pText()), 15_000, "the administration link");
      await pClick('a[href="/platform/admin"]');
      await waitFor(() => pExists(`tr[data-account-email=${JSON.stringify(PLATFORM_EMAIL)}]`), 20_000, "the accounts table");
      await waitFor(() => pExists(`tr[data-account-email=${JSON.stringify(TARGET)}]`), 10_000, "the account to manage");
      const other = TARGET;
      const row = (sel) => `tr[data-account-email=${JSON.stringify(other)}] ${sel}`;
      const clickIn = (re) => pe(`(() => { const b = [...document.querySelectorAll(${JSON.stringify(row("button"))})].find((x) => ${re}.test(x.textContent.trim())); if (!b) throw new Error("no button " + ${JSON.stringify(String(re))}); b.click(); return true; })()`);
      const rowText = () => pe(`document.querySelector(${JSON.stringify(row(""))}.trim()).innerText`);
      await clickIn(/^Disable$/);
      await waitFor(async () => /disabled/.test(await rowText()), 10_000, "disabled");
      await clickIn(/^Enable$/);
      await waitFor(async () => /active/.test(await rowText()), 10_000, "enabled");
      await clickIn(/^Make admin$/);
      await waitFor(async () => /Administrator/.test(await rowText()), 10_000, "promoted");
      await clickIn(/^Remove admin$/);
      await waitFor(async () => /Trainee/.test(await rowText()), 10_000, "demoted");
      if (/password/i.test(await pText())) throw new Error("the administration page shows something about passwords");
      return `bootstrap admin via the command-line tool; ${other}: disabled, enabled, promoted, demoted`;
    } finally {
      // Test cleanup only: the API keeps the last administrator, so demote the smoke account directly.
      spawnSync("docker", ["compose", "exec", "-T", "postgres", "psql", "-U", "mrta_owner", "-d", "mrta", "-c",
        `UPDATE platform_account SET role = 'TRAINEE' WHERE lower(email) = '${PLATFORM_EMAIL}'`], { cwd: ROOT });
    }
  });
  // ---- guest demo: no account, a private environment each, deleted on request (or after 24 hours) ----
  const guests = {};
  const gEval = (t, expr) => t.evaluate(expr);
  const gText = (t) => gEval(t, "document.body.innerText");
  const gApi = (t, path, init = {}) => gEval(t, `fetch(${JSON.stringify(path)}, { headers: { "Content-Type": "application/json" }, ...${JSON.stringify(init)} }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }))`);
  const gClick = (t, re) => gEval(t, `(() => { const el = [...document.querySelectorAll("button")].find((e) => ${re}.test(e.textContent.trim()) && !e.disabled); if (!el) throw new Error("no enabled button " + ${JSON.stringify(String(re))}); el.click(); return true; })()`);
  // Verbatim, as src/lib/accountPolicy.ts has it.
  const RETENTION = "Your account and all saved training data will be permanently deleted after 7 consecutive days of inactivity. Log in at least once every 7 days to keep your progress.";
  const GUEST_24H = "Guest environments are temporary and are automatically deleted after 24 hours.";

  await run("platform: account settings show the email, last activity and the retention policy", async () => {
    await plat.tab.goto("/platform");
    await waitFor(async () => /Data retention/.test(await pText()), 15_000, "the data retention section");
    const text = await pText();
    if (!text.includes(PLATFORM_EMAIL)) throw new Error("no registered email");
    if (!text.includes(RETENTION)) throw new Error("no retention policy text");
    const last = /Last qualifying activity: (.+?)(?: ·|\n)/.exec(text)?.[1];
    if (!last || last === "—") throw new Error("no last activity time");
    if (!/will be deleted after/.test(text)) throw new Error("no upcoming deletion date in account settings");
    const me = (await pApi("/api/v1/auth/me")).body;
    if (!me.retention?.applies) throw new Error("the policy doesn't apply to a registered trainee");
    const days = (Date.parse(me.retention.deletionAfter) - Date.parse(me.lastActivityAt)) / 86_400_000;
    if (Math.abs(days - 7) > 1e-6) throw new Error(`deletion date is ${days} days after the last activity, not 7`);
    const status = `deletion date ${me.retention.deletionAfter} = last activity + 7 days`;
    if (!/Delete my account/.test(text)) throw new Error("no account deletion option");
    return `last qualifying activity ${last}; ${status}`;
  });

  async function startGuest(name) {
    const { browserContextId } = await sendRaw("Target.createBrowserContext", {});
    const t = await openRawTab(name, browserContextId);
    await t.goto("/platform/login");
    await waitFor(async () => /Try Guest Demo/.test(await gText(t)), 15_000, "the Try Guest Demo button");
    await gClick(t, /^Try Guest Demo$/);
    await waitFor(async () => (await gEval(t, "location.pathname")) === "/desktop" && (await gEval(t, `!!document.querySelector('button[title="Service Desk"]')`)), 90_000, "the simulator desktop");
    const me = await gApi(t, "/api/v1/auth/me");
    if (me.status !== 200 || !me.body.guest) throw new Error(`not signed in as a guest: ${me.status}`);
    return { t, me: me.body };
  }

  await run("guest: sign-in and registration pages show the retention notice and Try Guest Demo", async () => {
    const { browserContextId } = await sendRaw("Target.createBrowserContext", {});
    const t = await openRawTab("public", browserContextId);
    for (const page of ["/platform/login", "/platform/register"]) {
      await t.goto(page);
      await waitFor(async () => /Try Guest Demo/.test(await gText(t)), 15_000, `${page}: Try Guest Demo`);
      const text = await gText(t);
      if (!text.includes(RETENTION)) throw new Error(`${page}: no retention notice`);
      if (!text.includes(GUEST_24H)) throw new Error(`${page}: no guest expiry notice`);
    }
    await t.goto("/");
    if (!/\/platform\/login/.test(await gEval(t, "location.pathname"))) throw new Error("the landing page isn't the sign-in page");
    await t.close();
    return "both pages: retention notice, guest button with the 24-hour notice; / lands there";
  });

  await run("guest: Try Guest Demo opens a private simulator, signed in, with a guest notice", async () => {
    guests.a = await startGuest("guestA");
    if (!(await gEval(guests.a.t, `!!document.querySelector('[aria-label="Guest demo notice"]')`))) throw new Error("no guest notice on the desktop");
    if (!(await gText(guests.a.t)).includes(GUEST_24H)) throw new Error("the desktop notice lacks the 24-hour text");
    const ops = await gApi(guests.a.t, "/api/tickets");
    if (ops.status !== 200) throw new Error(`the simulator API refused the guest: ${ops.status}`);
    return `environment ${guests.a.me.activeEnvironmentId.slice(0, 8)}…, expires ${guests.a.me.expiresAt}`;
  });

  await run("guest: a second guest gets its own account and environment; neither can reach the other", async () => {
    guests.b = await startGuest("guestB");
    const [a, b] = [guests.a.me, guests.b.me];
    if (a.accountId === b.accountId || a.activeEnvironmentId === b.activeEnvironmentId) throw new Error("two guests share an account or environment");
    expectError(/status of 404/);
    const cross = await gApi(guests.b.t, `/api/v1/environments/${a.activeEnvironmentId}/tickets`);
    if (cross.status !== 404) throw new Error(`guest B reached guest A's environment: ${cross.status}`);
    const mine = (await gApi(guests.b.t, "/api/v1/environments")).body;
    if (mine.length !== 1 || mine[0].id !== b.activeEnvironmentId) throw new Error("guest B lists other environments");
    return "separate accounts and environments; cross-access 404";
  });

  await run("guest: the platform page shows the demo panel and hides what a guest can't use", async () => {
    const t = guests.a.t;
    await t.goto("/platform");
    await waitFor(async () => /End the demo now/.test(await gText(t)), 15_000, "the guest panel");
    const text = await gText(t);
    if (!text.includes(GUEST_24H)) throw new Error("no 24-hour notice");
    if (!/GUEST/.test(text)) throw new Error("not marked as a guest");
    if (/Save snapshot|Delete my account|Change password|New environment/.test(text)) throw new Error("registered-only controls shown to a guest");
    expectError(/status of 403/);
    const more = await gApi(t, "/api/v1/environments", { method: "POST", body: JSON.stringify({ name: "another" }) });
    if (more.status !== 403) throw new Error(`a guest created an environment: ${more.status}`);
    const admin = await gApi(t, "/api/v1/admin/overview");
    if (admin.status !== 403) throw new Error(`a guest reached administration: ${admin.status}`);
    return "guest panel; snapshots/account/new-environment hidden; API refuses them (403)";
  });

  await run("guest: signed out of the simulator, the guest gets back in without a password", async () => {
    const t = guests.a.t;
    await t.goto("/desktop");
    await waitFor(async () => gEval(t, `!!document.querySelector('button[title="Service Desk"]')`), 30_000, "the desktop");
    expectError(/status of 401/);
    const out = await gApi(t, "/api/auth/logout", { method: "POST" });
    if (out.status >= 400) throw new Error(`simulator sign-out failed: ${out.status}`);
    await t.goto("/login");
    await waitFor(async () => /Continue as the demo administrator/.test(await gText(t)), 15_000, "the guest's way back in");
    if (/password/i.test(await gEval(t, `document.querySelector('[aria-label="Guest demo sign-in"]').innerText`))) {
      // The card may say "no password needed"; it must never ask for one.
      if (!/no password needed/i.test(await gEval(t, `document.querySelector('[aria-label="Guest demo sign-in"]').innerText`))) throw new Error("the guest card asks for a password");
    }
    await gClick(t, /Continue as the demo administrator/);
    await waitFor(async () => (await gEval(t, "location.pathname")) === "/desktop" && (await gEval(t, `!!document.querySelector('button[title="Service Desk"]')`)), 30_000, "back on the desktop");
    // The platform page offers the same (no simulated-administrator password form for a guest).
    await t.goto("/platform");
    await waitFor(async () => /End the demo now/.test(await gText(t)), 15_000, "the guest panel");
    if (await gEval(t, `!!document.querySelector('input[aria-label="Simulated administrator password"]')`)) throw new Error("a guest is shown the administrator password form");
    return "simulator sign-out → /login → one click → desktop; no password form on the platform page";
  });

  await run("guest: ending the demo deletes it; the other guest is unaffected", async () => {
    const t = guests.a.t;
    await gClick(t, /^End the demo now$/);
    await waitFor(async () => /^End the demo$/m.test(await gText(t)) || (await gEval(t, `[...document.querySelectorAll("button")].some((b) => b.textContent.trim() === "End the demo")`)), 5000, "the confirmation");
    await gClick(t, /^End the demo$/);
    await waitFor(async () => (await gEval(t, "location.search")).includes("demoEnded=1"), 30_000, "back on the sign-in page");
    if (!/demo was ended/.test(await gText(t))) throw new Error("no confirmation message");
    expectError(/status of 401/);
    if ((await gApi(t, "/api/v1/auth/me")).status !== 401) throw new Error("still signed in after ending the demo");
    const b = await gApi(guests.b.t, `/api/v1/environments/${guests.b.me.activeEnvironmentId}`);
    if (b.status !== 200) throw new Error(`guest B lost its environment: ${b.status}`);
    // Tidy up guest B the same way.
    if ((await gApi(guests.b.t, "/api/v1/guest/end", { method: "POST" })).status !== 204) throw new Error("ending guest B failed");
    for (const g of [guests.a, guests.b]) await g.t.close().catch(() => undefined);
    return "deleted at once, signed out, confirmation shown; guest B kept until it ended too";
  });
}

// ---- report ---------------------------------------------------------------------------
ws.close();
stopAll();
await sleep(500);
// Only now, with every tab closed: open pages would otherwise poll an environment that is being deleted.
await deleteSpringEnv();
rmSync(dir, { recursive: true, force: true });

const isReact = (m) => /Warning:|same key|unique "key"|React|hydrat/i.test(m.text);
const failing = messages.filter((m) => (m.level !== "warning" && m.level !== "log-warning" ? true : isReact(m)) && !expectedErrors.some((e) => e.step === m.step && e.re.test(m.text)));
console.log("\nSteps:");
for (const r of results) console.log(`  ${r.skipped ? "SKIP" : r.ok ? "PASS" : "FAIL"}  ${r.name}${r.note ? ` — ${r.note}` : ""}`);
console.log(`\nConsole messages: ${messages.length} (${failing.length} failing)`);
for (const m of messages) console.log(`  [${m.step}] ${m.level}: ${m.text.slice(0, 400).replace(/\s+/g, " ")}`);
const dupes = messages.filter((m) => /same key/i.test(m.text)).length;
console.log(`\nDuplicate-key warnings: ${dupes}`);
if (/Error/.test(serverLog)) console.log(`\nServer log errors:\n${serverLog.split("\n").filter((l) => /Error/.test(l)).slice(0, 20).join("\n")}`);
process.exit(results.every((r) => r.ok) && failing.length === 0 ? 0 : 1);
