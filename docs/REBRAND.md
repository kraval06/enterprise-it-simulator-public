# Rebrand: MRTA Help Desk Simulator → Enterprise IT Simulator

Date: 2026-12-02 · Branch: `springboot-migration` (local only, not pushed) · Nothing deployed or purchased.

> **Historical record.** This document describes the rebrand as it was done in the maintainer's original working copy.
> The branch, databases and verification results below refer to that copy, not to a fresh clone of this repository,
> which seeds Northstar Technologies from the start.

**Enterprise IT Simulator** — *An interactive enterprise IT training platform for realistic help desk
troubleshooting, systems administration, and infrastructure management.*

This was a controlled rebrand, not a migration. The Spring Boot system, its data, APIs, authentication, permissions,
environments and snapshots work exactly as before; only names and wording changed.

## 1. Two separate names

| | Before | Now | Where it lives |
|---|---|---|---|
| Product | "MRTA IT Help Desk Simulator" (built from the organization's short name) | **Enterprise IT Simulator**, fixed | `src/lib/product.ts`, `backend/.../common/Product.java` |
| Default simulated organization | Metro Regional Transit Authority (MRTA), `corp.mrta.test`, `MRTA-` | **Northstar Technologies** ("Northstar"), `corp.northstar.test`, `NST-` | `DEFAULT_ORG` in `src/lib/org.ts` and `OrganizationService.java` |

The product name no longer follows the organization: `appTitle()` returns `PRODUCT_NAME` whatever the environment is
called. Domains use the reserved `.test` top-level domain, so no simulated address can belong to a real organization.

## 2. What existing data keeps (nothing was renamed)

Every database and environment stores its own identity (`OrganizationSettings` / `organization_settings`). The default
is only used when a new one is created, so:

| Data | Identity after the rebrand | Verified |
|---|---|---|
| `prisma/dev.db` (your original SQLite) | MRTA, unchanged | SHA-1 `32731e92eb136c18` before and after |
| Developer environment (Postgres, imported) | MRTA, unchanged | all 114 non-empty tables fingerprinted before/after: identical |
| Baseline template v1 | MRTA, unchanged (kept for history and snapshots) | same fingerprint check: identical |
| **Baseline template v2** (new) | **Northstar** | installed 2026-12-02, 78 tables, 5,022 rows, sanitized |
| New trainee environments | **Northstar** (provisioning clones the newest template, v2) | browser walk-through on a fresh environment: `NST-LT0147` |
| Existing trainee environments | whatever they had (there were none) | — |

Old names in old data stay recognized:

- Renamed line-of-business apps (`TransitOps Dispatch` → `FieldOps Dispatch`, `Fare Revenue Portal` → `Revenue
  Reporting Portal`, `<Org> Fare Collection Client` → `<Org> Billing Client`) carry their former names. The legacy
  reconciler (`ensureReferenceData`) treats an app present under a former name as present, so no duplicate is created;
  scenarios and hints use whichever name the environment has (`lobAppName`, both backends).
- The headquarters site (`… Headquarters - Downtown Transit Center` → `… Headquarters - Downtown Campus`): site-scoped
  major incidents match both spellings (`siteAliases`, both backends).
- Open tickets keep working: resolution checks store the exact firewall rule name they were created with.

Before template v2 was installed, a full Postgres backup was taken: `<local-backups>/pre-rebrand-pg/`
(`deploy/backup.sh`, SHA-256 sums included). Existing backups, `<local-backups>/pre-springboot.db` and
`backups/` were not touched. No Git history was rewritten; no Flyway migration was added or changed.

## 3. Content changes

Transit wording was replaced with neutral equivalents in both backends identically (the parity rule):

| Before | After |
|---|---|
| Transit Scheduler / Transit Operations Manager | Logistics Scheduler / Fleet Operations Manager |
| Bus Operator / Rail Operator / Fare Collection Clerk | Delivery Driver / Equipment Operator / Billing Clerk |
| Riverside Rail Station | Riverside Branch Office |
| … Headquarters - Downtown Transit Center | … Headquarters - Downtown Campus |
| TransitOps Dispatch / Fare Revenue Portal | FieldOps Dispatch / Revenue Reporting Portal |
| `<Org>` Fare Collection Client, "fare system/server/portal" | `<Org>` Billing Client, "billing system/server", "revenue portal" |
| Firewall rule "Block - Legacy Fare Collection Port 8080" | "Block - Legacy Billing Port 8080" |
| FareReportAddin.dll, "the fare report thing" | RevenueReportAddin.dll, "the revenue report thing" |
| "fare-box memory cards", "transit conference" | "inventory-scanner memory cards", "industry conference" |
| Transportation share "Route schedules and timetables." | "Delivery routes and fleet schedules." |
| KB example "(for example TransitOps Dispatch)" | "(for example a line-of-business dispatch app)" |

Kept on purpose (neutral, and matched by code): the Transportation department, North Yard Operations Facility, South
Maintenance Depot (`NorthYard-SW01`, `SouthDepot-SW01`), Customer Service Center - Union Plaza, IT Data Center Annex.
Lists keep their lengths, so the deterministic seed produces the same people and devices.

Note for `dev:legacy`: the legacy server's Knowledge Base sync rewrites maintained articles whose text changed (it
always has; hand-edited articles are skipped). The next legacy start would update that one KB article's example
wording in `dev.db`. Nothing else in `dev.db` changes.

## 4. Product branding

| Item | Change |
|---|---|
| Browser title, description, application name | static metadata from `PRODUCT_NAME` / `PRODUCT_TAGLINE` (`src/app/layout.tsx`) |
| Icon | new neutral `src/app/icon.svg` (monitor with check mark); the Create Next App `favicon.ico` removed |
| Platform header | product name and tagline (`PlatformShell.tsx`) |
| Account e-mails | "Enterprise IT Simulator" (`AuthService.java`); default sender `Enterprise IT Simulator <no-reply@…>` (`application.yml`, `deploy/compose.prod.yml`, `deploy/env.example`) |
| `package.json` | name `enterprise-it-simulator`, description |
| `backend/pom.xml` | description |
| Dev server banner | "Enterprise IT Simulator — dev server" |
| Customization form | example name "Bluewater Logistics" |
| `public/` | the unused Create Next App SVGs (including the Next.js and Vercel logos) removed |
| Docs | README, CLAUDE.md, ORG-MIGRATION.md, this file, CHANGELOG, PROGRESS |

## 5. Internal identifiers kept (compatibility)

Renaming these would break running installations, data or history for no visible benefit:

- Environment variables `MRTA_*` (`.env`, `deploy/.env`, compose files, scripts).
- Java package `io.mrta.simulator`, Maven artifact `simulator-backend`.
- Cookie and storage names (`MRTA_PLATFORM_SESSION`, `mrta:` browser events and keys).
- Docker Compose project `mrta` (its volumes hold your data), database and roles `mrta`, `mrta_owner`, `mrta_app`.
- Flyway migration history, the repository directory name, backup paths.

## 6. Tests added or changed

- `tests/brand-defaults.test.ts` (new, 6 tests): product name, Northstar default on reserved domains, a database
  without an identity gets Northstar while one with an identity keeps it, no transit terms in default reference data,
  site aliases, pre-rebrand app names neither duplicated nor broken.
- `BrandDefaultsIT` (new, 4 tests): a provisioned environment without its own identity is Northstar; one with an
  identity keeps it; the product name is fixed; `lobAppName` and `siteAliases` handle old data.
- Browser walk-through: new step "product branding" (title, description, icon, no old product name); the onboarding
  step now reads the environment's own computer-name prefix (`NST` on a fresh Spring environment, `MRTA` on the
  developer data).
- The TypeScript suite's fixture database now stores the pre-rebrand identity explicitly before seeding
  (`scripts/run-tests.mjs`), and test processes load the stored identity as the server does
  (`tests/support/load-organization.mts`). `EnvironmentCustomizationIT` does the same in Postgres.
- `zz-operations` asset-lifecycle test: picks a laptop with no repair history (it silently depended on test order).

## 7. Results

| Suite | Result |
|---|---|
| Backend (JUnit, Testcontainers; includes `BrandDefaultsIT`) | 88/88 |
| TypeScript suite (`npm test`, includes `brand-defaults`) | 297/297 (8 full runs; see note) |
| Browser walk-through, Spring (fresh Northstar environment) | 33/33 |
| Browser walk-through, legacy (copy of `dev.db`, MRTA) | 24/24 |
| Multi-tenant acceptance (§28) | 18/18 |
| Deployment acceptance (§29), clean production stack with the Northstar baseline | 17/17 |
| Scenario parity, legacy vs Spring on the new baseline | 139 scenarios, 1,421 changes, 0 differences |
| Customization parity | identical |
| Rollback rehearsal (Spring → legacy → Spring) | 5/5; no data changed by switching |
| Type check, lint (0 errors), both frontend builds | clean |
| `prisma/dev.db` | SHA-1 `32731e92eb136c18`, unchanged |
| Developer environment, template v1 | content fingerprints identical before and after |

Note on intermittent tests. Two existing tests failed once each across the day's runs and passed on every rerun:
- `zz-operations` asset lifecycle: it assumed the laptop it picks had no earlier keyboard repairs. Fixed; it now
  counts from the repairs already on record.
- `workplace-technician-automation` "credited to the technician who fixed it" failed once in 8 runs. The test and its
  code are untouched by the rebrand; it's timing-sensitive and recorded here for a later look.

Harness fixes found along the way:
- §29 looked up `MRTA-DNS01` by name. It now finds the `*-DNS01` server.
- §29's portal-account step meant to skip IT staff but compared the department with "IT" instead of "Information
  Technology". It now also skips staff logins.
- The rollback rehearsal now prints each failing test in full.

## 8. Publication-readiness audit

| Area | Finding | Recommendation |
|---|---|---|
| Secrets | None in tracked files or in any commit: no keys or tokens matching common formats; the real `AUTH_SECRET` and `MRTA_ADMIN_PASSWORD` values from `.env` appear nowhere in Git. `.env`, `deploy/.env`, `*.db` are ignored. Tracked passwords are local-development defaults (`postgres_dev`, `mrta_app_dev` in `docker-compose.yml`/`.env.example`) and test fixtures | Fine to publish. Production credentials are generated on the server (`docs/DEPLOYMENT.md`, `openssl rand`) |
| Personal identity | The creator's name was the legacy backend's default administrator and appeared in the baseline sanitizer's replacement table | Resolved for publication: the default administrator is the generic, fictional `admin` / "IT Administrator" (configurable with `MRTA_ADMIN_*`); the sanitizer replaces whatever administrator identity a seed has, with no names in code. The creator is credited in the README and LICENSE |
| Commit metadata | The development history's commits carry the author's name and machine-generated e-mail addresses | The public repository was published as a fresh repository whose history starts from a single initial commit (2026-12-02) with a privacy-safe author identity; the earlier development history is not included |
| Employer data | No real employer or customer data; no real e-mail addresses or domains in tracked files (all are `.test`/`.example`/`.invalid`) | — |
| Former brand in history | Earlier commits and docs (`CHANGELOG`, `docs/migration/*`, `CHECKLIST.md`) describe the MRTA era; the original developer data is MRTA | Historical record, left as is |
| License | No LICENSE file | Resolved: MIT (`LICENSE`); `package.json` stays `"private": true` (no npm publishing) |
| Dependencies | npm: 329 MIT, 28 Apache-2.0, ISC, BSD; MPL-2.0 only in build/test tools (lightningcss, axe-core); LGPL-3.0 `libvips` via `sharp` (dynamically linked, Next.js image optimization); `caniuse-lite` CC-BY-4.0. Java: Spring, Hibernate, PostgreSQL driver, AWS SDK, Testcontainers (Apache-2.0/EPL/BSD) | Compatible with publishing under a permissive license |
| Assets and trademarks | The only bundled image is the new `icon.svg`; fonts are Geist (OFL) via `next/font`. The simulation names real products (Windows, Active Directory, Entra ID, Intune, Microsoft 365, ServiceNow, Workday, Concur) and imitates a Windows-11-style desktop. The Start buttons originally drew the Windows logo and several app icons resembled vendor logos; for v1.0.0 they were replaced with original, generic symbols (`src/components/desktop/StartGlyph.tsx`, `src/components/icons/appIcons.tsx`) | Product names are used only to describe what is simulated. Resolved: generic icons, an independence notice on the sign-in and platform pages, and the README disclaimer |
