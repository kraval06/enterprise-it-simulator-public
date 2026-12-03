/**
 * Preloaded into every test process by scripts/run-tests.mjs: loads the database's stored organization identity into
 * the process, as the server does at startup (src/instrumentation.ts). Without it a test process would use the
 * built-in default (Northstar Technologies), not the identity its database was seeded with.
 */
import { loadOrganization } from "../../src/server/services/organizationService";

await loadOrganization();
