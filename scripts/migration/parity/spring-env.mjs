/**
 * Removes an environment a harness imported for one run, through the platform API (DELETE /api/v1/environments/{id},
 * the same path a trainee uses): signs in as the harness's throwaway owner, then deletes with the name typed back.
 * KEEP / KEEP_DIR keep it for inspection. Never throws: a failed cleanup is reported, not fatal.
 */
/** The shared harness owner registers with whichever harness ran first; both passwords are tried. */
export const HARNESS_PASSWORDS = ["scenario parity password", "validator parity password"];

export async function deleteHarnessEnvironment(spring, email, envId, name = "Developer environment (imported)") {
  if (!envId || process.env.KEEP || process.env.KEEP_DIR) return;
  try {
    const jar = new Map();
    const keep = (res) => {
      for (const c of res.headers.getSetCookie()) {
        const [kv] = c.split(";");
        const i = kv.indexOf("=");
        jar.set(kv.slice(0, i), kv.slice(i + 1));
      }
    };
    const send = async (method, path, body) => {
      const headers = { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; ") };
      if (body !== undefined) headers["content-type"] = "application/json";
      if (method !== "GET" && jar.has("XSRF-TOKEN")) headers["x-xsrf-token"] = decodeURIComponent(jar.get("XSRF-TOKEN"));
      const res = await fetch(spring + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: "manual" });
      keep(res);
      return res;
    };
    await send("GET", "/api/v1/auth/csrf");
    let signedIn = false;
    for (const password of HARNESS_PASSWORDS) {
      if ((await send("POST", "/api/v1/auth/login", { email, password })).status === 200) {
        signedIn = true;
        break;
      }
      await send("GET", "/api/v1/auth/csrf");
    }
    if (!signedIn) throw new Error("couldn't sign in as the harness owner");
    await send("GET", "/api/v1/auth/csrf");
    const del = await send("DELETE", `/api/v1/environments/${envId}`, { confirmName: name });
    if (del.status !== 204) throw new Error(`delete ${del.status} ${await del.text()}`);
  } catch (e) {
    console.warn(`couldn't delete harness environment ${envId}: ${e.message}`);
  }
}
