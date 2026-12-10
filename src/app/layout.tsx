import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import "./globals.css";
import { OrgProvider } from "@/components/org/OrgProvider";
import { PRODUCT_NAME, PRODUCT_TAGLINE } from "@/lib/product";
import { loadOrganization as loadLegacyOrganization } from "@/server/services/organizationService";
import { backendGet, springMode } from "@/lib/backend";
import { DEFAULT_ORG, setOrgCache, type OrgConfig } from "@/lib/org";
import SpringFetchBridge from "@/components/platform/SpringFetchBridge";

/** Spring mode: the active environment's organization; the default branding on platform pages. */
async function loadOrganization(): Promise<OrgConfig> {
  if (!springMode()) return loadLegacyOrganization();
  const r = await backendGet<OrgConfig>("/api/v1/sim/organization", { soft: true });
  const o = r.body ?? DEFAULT_ORG;
  setOrgCache(o);
  return o;
}

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

// Branding comes from the database (OrganizationSettings), so no page may be prerendered
// with the identity baked in at build time.
export const dynamic = "force-dynamic";

// The product's name, never the simulated organization's (which each trainee can change).
export const metadata: Metadata = {
  title: PRODUCT_NAME,
  description: PRODUCT_TAGLINE,
  applicationName: PRODUCT_NAME,
};

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  // Read on every request: a migration takes effect on the next page load after a restart,
  // and nothing keeps a stale copy.
  const o = await loadOrganization();
  return (
    <html lang="en" className={`${geistSans.variable} ${geistMono.variable} h-full antialiased`}>
      <body className="min-h-full flex flex-col">
        {springMode() && <SpringFetchBridge />}
        <OrgProvider value={o}>{children}</OrgProvider>
      </body>
    </html>
  );
}
