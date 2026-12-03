/**
 * The simulated organization's identity: names, domains and naming prefixes.
 *
 * One source of truth (the OrganizationSettings row, loaded by organizationService on the
 * server and handed to the browser by <OrgProvider>). Everything that creates or displays
 * an organizational identifier goes through the helpers below instead of a literal, so
 * `npm run org:migrate` can rename the whole organization.
 *
 * Client-safe: no database access here. `org()` returns the cached identity, which is the
 * default (Northstar Technologies) until the server loads the stored row or the provider sets it in the browser.
 */

import { PRODUCT_NAME } from "./product";

export interface OrgIdentity {
  /** "Northstar Technologies" */
  name: string;
  /** "Northstar": brand word in labels, locations, software publisher… */
  shortName: string;
  /** Mail / UPN suffix: username@emailDomain */
  emailDomain: string;
  /** Active Directory DNS domain: OU paths, distinguished names, FQDNs, DNS suffix */
  adDomain: string;
  /** Computer-name prefix without the hyphen: NST → NST-LT0148, NST-DC01 */
  hostnamePrefix: string;
  serviceDeskName: string;
  portalName: string;
}

export interface OrgConfig extends OrgIdentity {
  /** Increments on every migration (invalidates memoized text built from the identity). */
  revision: number;
  /** Earlier identities, newest first: history written under them is still recognised. */
  former: OrgIdentity[];
}

/**
 * The organization a NEW database or environment starts with: a neutral, fictional company. Existing databases keep
 * the identity stored in their OrganizationSettings row (environments created before the rebrand stay as they were).
 * Domains use the reserved .test top-level domain, so no address can belong to a real organization.
 */
export const DEFAULT_ORG: OrgConfig = {
  name: "Northstar Technologies",
  shortName: "Northstar",
  emailDomain: "corp.northstar.test",
  adDomain: "corp.northstar.test",
  hostnamePrefix: "NST",
  serviceDeskName: "Northstar IT Service Desk",
  portalName: "Northstar IT Self-Service",
  revision: 0,
  former: [],
};

export const IDENTITY_FIELDS = ["name", "shortName", "emailDomain", "adDomain", "hostnamePrefix", "serviceDeskName", "portalName"] as const;

const g = globalThis as unknown as { __mrtaOrg?: OrgConfig };

/** The organization as currently loaded (server: stored row; browser: from the provider). */
export function org(): OrgConfig {
  return g.__mrtaOrg ?? DEFAULT_ORG;
}

/** Replace the cached identity (organizationService on load; OrgProvider in the browser). */
export function setOrgCache(config: OrgConfig) {
  g.__mrtaOrg = config;
}

/** A stable key for memoizing text derived from the identity. */
export function orgKey(o: OrgIdentity = org()) {
  return IDENTITY_FIELDS.map((f) => o[f]).join("|");
}

/** Memoize a builder per organization identity (rebuilt after a migration). */
export function perOrg<T>(build: (o: OrgConfig) => T): () => T {
  let key: string | null = null;
  let value: T;
  return () => {
    const o = org();
    const k = orgKey(o);
    if (k !== key) {
      value = build(o);
      key = k;
    }
    return value;
  };
}

// ── Identifier builders ─────────────────────────────────────────────────────────────────

/** The product's name, the same for every organization (src/lib/product.ts); kept for existing callers. */
export const appTitle = () => PRODUCT_NAME;
export const emailFor = (username: string, o: OrgIdentity = org()) => `${username}@${o.emailDomain}`;
/** Entra/M365 user principal name (the UPN suffix is the mail domain, as in most tenants). */
export const upnFor = emailFor;
/** "DC=corp,DC=mrta,DC=test" */
export const dcComponents = (adDomain: string = org().adDomain) =>
  adDomain
    .split(".")
    .map((p) => `DC=${p}`)
    .join(",");
/** "CN=Jane Doe,OU=Finance,DC=corp,DC=mrta,DC=test" */
export const distinguishedName = (cn: string, ou: string, o: OrgIdentity = org()) => `CN=${cn},OU=${ou},${dcComponents(o.adDomain)}`;
/** "corp.mrta.test/Finance" (OrganizationalUnit.path) */
export const ouPath = (...names: string[]) => [org().adDomain, ...names].join("/");
/** A server or other prefixed network name: srv("FS01") → "NST-FS01". */
export const srv = (role: string, o: OrgIdentity = org()) => `${o.hostnamePrefix}-${role}`;
/** "mrta-dns01.corp.mrta.test" */
export const fqdn = (host: string, o: OrgIdentity = org()) => `${host.toLowerCase()}.${o.adDomain}`;
/** The corporate Wi-Fi network name. */
export const corpSsid = (o: OrgIdentity = org()) => `${o.hostnamePrefix}-Corp`;
/** The headquarters location label used for employees, assets and printers. */
const HQ_SUFFIX = " Headquarters - Downtown Campus";
/** Earlier wording of the headquarters site; data created before the rebrand still uses it. */
const FORMER_HQ_SUFFIXES = [" Headquarters - Downtown Transit Center"];
export const headquarters = (o: OrgIdentity = org()) => `${o.shortName}${HQ_SUFFIX}`;

/**
 * Every spelling a site has had, for matching office locations: the headquarters site was renamed in the rebrand, and
 * environments created before it keep the old name in their data.
 */
export function siteAliases(site: string): string[] {
  if (!site.endsWith(HQ_SUFFIX)) return [site];
  const stem = site.slice(0, -HQ_SUFFIX.length);
  return [site, ...FORMER_HQ_SUFFIXES.map((s) => stem + s)];
}
/** Every hostname prefix the organization has used (current first), for recognising history. */
export const allHostnamePrefixes = (o: OrgConfig = org()) => [...new Set([o.hostnamePrefix, ...o.former.map((f) => f.hostnamePrefix)])];
export const allShortNames = (o: OrgConfig = org()) => [...new Set([o.shortName, ...o.former.map((f) => f.shortName)])];
const reEscape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Matches a workstation name under any prefix the organization has used, e.g. NST-LT0148. */
export const workstationNamePattern = (o: OrgConfig = org()) => new RegExp(`\\b(?:${allHostnamePrefixes(o).map(reEscape).join("|")})-[A-Z]{2}\\d{3,}\\b`, "gi");

/** Server role keys: the part after the prefix. One list, used by the seed, infrastructure and migration. */
export const SERVER_ROLES = ["DC01", "DC02", "DNS01", "DNS02", "DHCP01", "FS01", "FS02", "APP01", "APP02", "VPN-GW01"] as const;
/** The technician's own (fictional) admin workstation shown in PowerShell/CMD prompts. */
export const ADMIN_WORKSTATION_ROLE = "ADMIN01";

// ── Validation ─────────────────────────────────────────────────────────────────────────

/** NetBIOS computer-name limit Windows enforces. */
export const MAX_HOSTNAME_LENGTH = 15;

export function domainProblem(domain: string): string | null {
  const d = domain.trim();
  if (!d) return "A domain is required.";
  if (d !== d.toLowerCase()) return "Use lower case.";
  if (d.length > 253) return "A domain name can't be longer than 253 characters.";
  const labels = d.split(".");
  if (labels.length < 2) return "Use at least two labels, e.g. northstar.example.";
  for (const l of labels) {
    if (!l) return "Empty label (two dots in a row, or a leading/trailing dot).";
    if (l.length > 63) return `"${l}" is longer than 63 characters.`;
    if (!/^[a-z0-9-]+$/.test(l)) return `"${l}" may only contain letters, digits and hyphens.`;
    if (l.startsWith("-") || l.endsWith("-")) return `"${l}" can't start or end with a hyphen.`;
  }
  if (!/^[a-z]{2,63}$/.test(labels.at(-1)!)) return "The last label must be letters only (e.g. .example, .test, .com).";
  return null;
}

export function hostnamePrefixProblem(prefix: string): string | null {
  const p = prefix.trim();
  if (!p) return "A prefix is required.";
  if (!/^[A-Z][A-Z0-9]*$/.test(p)) return "Use upper-case letters and digits only, starting with a letter (no hyphen: it's added for you).";
  // The longest server name (VPN-GW01) must still fit the NetBIOS limit.
  const longest = Math.max(...SERVER_ROLES.map((r) => r.length), "LT0000".length);
  if (p.length + 1 + longest > MAX_HOSTNAME_LENGTH) return `Too long: ${p}-VPN-GW01 would exceed the ${MAX_HOSTNAME_LENGTH}-character computer-name limit (max ${MAX_HOSTNAME_LENGTH - 1 - longest} characters).`;
  return null;
}

export function textProblem(label: string, value: string, max: number): string | null {
  const v = value.trim();
  if (!v) return `${label} is required.`;
  if (v.length > max) return `${label} can't be longer than ${max} characters.`;
  if (/[\u0000-\u001f<>]/.test(v)) return `${label} can't contain control characters or < >.`;
  return null;
}

export function shortNameProblem(value: string): string | null {
  const t = textProblem("Short name", value, 16);
  if (t) return t;
  if (!/^[A-Za-z][A-Za-z0-9&]*$/.test(value.trim())) return "Short name: letters and digits only, starting with a letter, no spaces.";
  return null;
}

/** Every problem with a proposed identity, by field. */
export function identityProblems(o: OrgIdentity): Partial<Record<keyof OrgIdentity, string>> {
  const out: Partial<Record<keyof OrgIdentity, string>> = {};
  const set = (k: keyof OrgIdentity, p: string | null) => p && (out[k] = p);
  set("name", textProblem("Organization name", o.name, 80));
  set("shortName", shortNameProblem(o.shortName));
  set("emailDomain", domainProblem(o.emailDomain));
  set("adDomain", domainProblem(o.adDomain));
  set("hostnamePrefix", hostnamePrefixProblem(o.hostnamePrefix));
  set("serviceDeskName", textProblem("Service Desk name", o.serviceDeskName, 60));
  set("portalName", textProblem("Portal name", o.portalName, 60));
  return out;
}
