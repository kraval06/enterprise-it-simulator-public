"use client";

import { createContext, useContext } from "react";
import { DEFAULT_ORG, setOrgCache, type OrgConfig } from "@/lib/org";

const OrgContext = createContext<OrgConfig>(DEFAULT_ORG);

/**
 * Hands the stored organization identity (read by the root layout on every request) to
 * client components. It also sets the browser-side cache so shared helpers in
 * src/lib/org.ts (srv(), emailFor()…) return the same values in the browser.
 */
export function OrgProvider({ value, children }: { value: OrgConfig; children: React.ReactNode }) {
  setOrgCache(value);
  return <OrgContext.Provider value={value}>{children}</OrgContext.Provider>;
}

export const useOrg = () => useContext(OrgContext);
