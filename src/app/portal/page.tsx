import { redirect } from "next/navigation";
import { getCurrentOperator } from "@/lib/auth";
import PortalApp from "@/components/portal/PortalApp";
import { loadOrganization } from "@/server/services/organizationService";
import { backendGet, springMode } from "@/lib/backend";
import { DEFAULT_ORG } from "@/lib/org";

export async function generateMetadata() {
  if (springMode()) return { title: (await backendGet<{ portalName: string }>("/api/v1/sim/organization")).body?.portalName ?? DEFAULT_ORG.portalName };
  return { title: (await loadOrganization()).portalName };
}

export default async function PortalPage() {
  const operator = await getCurrentOperator();
  if (!operator) redirect("/login");
  if (operator.role !== "EMPLOYEE") redirect("/desktop");
  return <PortalApp displayName={operator.displayName} />;
}
