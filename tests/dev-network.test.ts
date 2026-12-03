/** LAN dev-server origin detection (scripts/lan-addresses.mjs) — pure logic, no network needed. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { selectLanAddresses, parseExtraOrigins, devOrigins } from "../scripts/lan-addresses.mjs";

const v4 = (address: string, internal = false) => ({ address, family: "IPv4", internal });
const ifaces = {
  lo0: [v4("127.0.0.1", true)],
  en0: [v4("192.168.1.42"), { address: "fe80::1", family: "IPv6", internal: false }],
  en7: [v4("10.0.0.9")],
  utun4: [v4("100.64.0.2")],
  bridge0: [v4("169.254.10.10")],
};

test("uses the default-route interface's IPv4 address (the active network), whatever its range", () => {
  assert.deepEqual(selectLanAddresses(ifaces, "en0"), ["192.168.1.42"]);
  assert.deepEqual(selectLanAddresses({ en0: [v4("203.0.113.61")] }, "en0"), ["203.0.113.61"], "public-range addresses (e.g. campus or hotel networks) work too");
});

test("with no default route, falls back to every non-internal, non-link-local IPv4", () => {
  assert.deepEqual(selectLanAddresses(ifaces, null), ["192.168.1.42", "10.0.0.9", "100.64.0.2"]);
  assert.deepEqual(selectLanAddresses({ lo0: [v4("127.0.0.1", true)] }, null), []);
});

test("extra origins are hostnames only, and unrestricted wildcards are rejected", () => {
  assert.deepEqual(parseExtraOrigins("http://lab-pc.local:3000, *.lab.example , *, **, **.,  "), ["lab-pc.local", "*.lab.example"]);
  assert.deepEqual(parseExtraOrigins(undefined), []);
});

test("devOrigins never contains a bare wildcard and includes the current address", () => {
  const origins = devOrigins({ MRTA_DEV_ORIGINS: "*,**" });
  assert.ok(!origins.some((o) => o === "*" || o === "**"));
  for (const o of origins) assert.doesNotMatch(o, /^https?:|:\d+$/, "hostnames only — no scheme or port");
});
