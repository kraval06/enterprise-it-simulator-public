/** Built-in Entra ID directory roles modeled by the simulator. Privileged roles may only
 * be assigned to enabled, MFA-registered accounts (the organization's admin-account policy). */
export const ENTRA_ROLES = [
  { name: "Global Administrator", privileged: true, description: "Manage all aspects of Microsoft Entra ID and services that use Entra identities." },
  { name: "Privileged Role Administrator", privileged: true, description: "Manage role assignments in Entra ID." },
  { name: "User Administrator", privileged: true, description: "Create and manage users and groups, reset passwords for non-admins." },
  { name: "Intune Administrator", privileged: true, description: "Full access to Microsoft Intune." },
  { name: "Security Administrator", privileged: true, description: "Manage security policies and Conditional Access." },
  { name: "Helpdesk Administrator", privileged: false, description: "Reset passwords and revoke sessions for non-administrators." },
  { name: "Authentication Administrator", privileged: false, description: "View, set and reset authentication methods for non-administrators." },
  { name: "Security Reader", privileged: false, description: "Read-only access to security information and reports." },
  { name: "Reports Reader", privileged: false, description: "Read sign-in and usage reports." },
] as const;

export type EntraRoleName = (typeof ENTRA_ROLES)[number]["name"];
export const entraRole = (name: string) => ENTRA_ROLES.find((r) => r.name === name);
