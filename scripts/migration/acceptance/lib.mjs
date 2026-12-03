/**
 * Shared by the acceptance tests. Which stack they talk to:
 *   MRTA_BACKEND_URL   base URL of the API (default http://127.0.0.1:8080: the dev compose backend; through Caddy for
 *                      the production stack)
 *   MRTA_COMPOSE_FILE  compose file for docker commands (default: docker-compose.yml), MRTA_ENV_FILE its env file
 */
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
export const BASE = (process.env.MRTA_BACKEND_URL ?? "http://127.0.0.1:8080").replace(/\/$/, "");
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** `docker compose` for the stack under test. */
export function compose(args, opts = {}) {
  const pre = [];
  if (process.env.MRTA_COMPOSE_FILE) pre.push("-f", process.env.MRTA_COMPOSE_FILE);
  if (process.env.MRTA_ENV_FILE) pre.push("--env-file", process.env.MRTA_ENV_FILE);
  return spawnSync("docker", ["compose", ...pre, ...args], { cwd: root, encoding: "utf8", maxBuffer: 1 << 28, ...opts });
}

/** Postgres as the schema owner, which bypasses row-level security: the view from outside the application. */
export function psql(sql, user = "mrta_owner") {
  const r = compose(["exec", "-T", "postgres", "psql", "-U", user, "-d", "mrta", "-At", "-c", sql]);
  if (r.status !== 0) throw new Error(`psql: ${r.stderr}`);
  return r.stdout.trim();
}

export const uuid = (s) => {
  if (!/^[0-9a-f-]{36}$/.test(s ?? "")) throw new Error(`not an environment id: ${s}`);
  return s;
};

/** What trainees and the jobs acting for them can change, minus fields background jobs move on their own. */
export function fingerprint(env) {
  const e = uuid(env);
  return psql(`SELECT md5(coalesce(string_agg(x, '|' ORDER BY x), '')) || ' ' || count(*) FROM (
    SELECT 'e:' || id || ':' || ad_enabled || ':' || ad_locked_out || ':' || entra_enabled || ':' || employment_status AS x FROM employee WHERE environment_id = '${e}'
    UNION ALL SELECT 'g:' || employee_id || ':' || group_id FROM group_membership WHERE environment_id = '${e}'
    UNION ALL SELECT 's:' || resource_id || ':' || name || ':' || status || ':' || coalesce(blocker, '') FROM infra_service WHERE environment_id = '${e}'
    UNION ALL SELECT 'd:' || id || ':' || ethernet_enabled || ':' || wifi_enabled FROM device WHERE environment_id = '${e}'
    UNION ALL SELECT 't:' || id || ':' || short_description FROM ticket WHERE environment_id = '${e}'
  ) q`);
}
export const rowsIn = (env, table, where) => Number(psql(`SELECT count(*) FROM ${table} WHERE environment_id = '${uuid(env)}' AND ${where}`));

/** A browser: cookie jar + CSRF header, like SpringFetchBridge. */
export class Client {
  constructor(name, password) {
    this.name = name;
    this.password = password;
    this.jar = new Map();
  }
  headers(method, body) {
    const headers = { cookie: [...this.jar].map(([k, v]) => `${k}=${v}`).join("; "), accept: "application/json" };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (method !== "GET" && this.jar.has("XSRF-TOKEN")) headers["x-xsrf-token"] = decodeURIComponent(this.jar.get("XSRF-TOKEN"));
    return headers;
  }
  keep(res) {
    for (const c of res.headers.getSetCookie()) {
      const kv = c.split(";")[0];
      this.jar.set(kv.slice(0, kv.indexOf("=")), kv.slice(kv.indexOf("=") + 1));
    }
  }
  async send(method, path, body, extra = {}) {
    const res = await fetch(BASE + path, { method, headers: { ...this.headers(method, body), ...extra }, body: body === undefined ? undefined : JSON.stringify(body), redirect: "manual" });
    this.keep(res);
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: res.status, body: json, headers: res.headers };
  }
  /** The simulator API of the active environment, as the UI calls it (/api/<x>; Spring serves it as /api/v1/sim/<x>). */
  sim(method, path, body) {
    return this.send(method, `/api/v1/sim${path}`, body);
  }
  async ok(method, path, body, want = [200, 201]) {
    const r = await this.sim(method, path, body);
    if (!want.includes(r.status)) throw new Error(`${this.name}: ${method} ${path} → ${r.status} ${JSON.stringify(r.body)?.slice(0, 300)}`);
    return r.body;
  }
  /** Signs in to the platform, registering on the first run. */
  async platformSignIn(email, displayName) {
    await this.send("GET", "/api/v1/auth/csrf");
    let how = "signed in";
    if ((await this.send("POST", "/api/v1/auth/login", { email, password: this.password })).status !== 200) {
      const reg = await this.send("POST", "/api/v1/auth/register", { email, displayName, password: this.password });
      if (reg.status !== 201) throw new Error(`${this.name}: sign-up failed ${reg.status} ${JSON.stringify(reg.body)}`);
      how = "registered";
    }
    await this.send("GET", "/api/v1/auth/csrf");
    return how;
  }
  async activate(envId) {
    const r = await this.send("POST", `/api/v1/environments/${envId}/activate`, {});
    if (r.status !== 200) throw new Error(`${this.name}: activate ${r.status}`);
  }
  async simSignIn(username, password) {
    const r = await this.sim("POST", "/auth/login", { username, password });
    if (r.status !== 200) throw new Error(`${this.name}: simulated sign-in as ${username} → ${r.status} ${JSON.stringify(r.body)}`);
  }
}

/** Waits until the API answers (after a start or restart). */
export async function waitForApi(ms = 240_000) {
  return waitFor(async () => {
    const status = await fetch(`${BASE}/api/v1/auth/csrf`).then((r) => r.status, () => 0);
    return status >= 200 && status < 300;
  }, ms, "the API");
}

export async function waitFor(fn, ms, what) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(1000);
  }
}

export const expect = (cond, msg) => {
  if (!cond) throw new Error(msg);
};

/** Numbered steps, printed as they finish. */
export function reporter() {
  const results = [];
  const step = async (n, title, fn) => {
    try {
      const note = await fn();
      results.push({ n, title, ok: true, note: note ?? "" });
      console.log(`  PASS  ${String(n).padStart(2)}. ${title}${note ? ` — ${note}` : ""}`);
    } catch (err) {
      results.push({ n, title, ok: false, note: err.message });
      console.log(`  FAIL  ${String(n).padStart(2)}. ${title} — ${err.message}`);
    }
  };
  return { results, step };
}

/** Provisions a fresh environment for a signed-in trainee (removing its previous ones) and signs in as its admin. */
export async function provision(t) {
  for (const e of (await t.admin.send("GET", "/api/v1/environments")).body ?? []) {
    const d = await t.admin.send("DELETE", `/api/v1/environments/${e.id}`, { confirmName: e.name });
    expect(d.status === 204, `${t.label}: couldn't remove the previous environment (${d.status})`);
  }
  const c = await t.admin.send("POST", "/api/v1/environments", { name: `${t.label} acceptance` });
  expect(c.status === 201, `${t.label}: create ${c.status} ${JSON.stringify(c.body)}`);
  t.env = c.body.id;
  return t;
}
export async function awaitReady(t, simAdminPassword) {
  t.envName = (await waitFor(async () => {
    const g = await t.admin.send("GET", `/api/v1/environments/${t.env}`);
    expect(g.body?.status !== "FAILED", `${t.label}: provisioning failed: ${g.body?.provisioningError}`);
    return g.body?.status === "READY" ? g.body : null;
  }, 300_000, `${t.label}'s environment`)).name;
  const pw = await t.admin.send("PUT", `/api/v1/environments/${t.env}/sim-admin/password`, { password: simAdminPassword });
  expect(pw.status === 200, `${t.label}: sim-admin password ${pw.status}`);
  t.adminUser = pw.body.username;
  await t.admin.activate(t.env);
  await t.admin.simSignIn(t.adminUser, simAdminPassword);
}
