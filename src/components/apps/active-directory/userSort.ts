/**
 * Sorting for ADUC's users table. Pure so it can be unit tested. Sort state lives in
 * OrganizationalUnitsPanel and is applied the same way to an OU's users and to search
 * results, so it persists as you move between OUs or start/clear a search.
 */
export type UserSortKey = "displayName" | "lastName" | "username" | "jobTitle" | "department" | "ou" | "status";
export type SortDirection = "asc" | "desc";

export interface SortableUser {
  displayName: string;
  lastName: string;
  username: string;
  jobTitle: string;
  adEnabled: boolean;
  adLockedOut: boolean;
  department: { name: string } | null;
  organizationalUnit: { name: string } | null;
}

export const DEFAULT_USER_SORT: { key: UserSortKey; direction: SortDirection } = { key: "displayName", direction: "asc" };

export function userStatusLabel(u: Pick<SortableUser, "adEnabled" | "adLockedOut">): string {
  if (u.adLockedOut) return "Locked out";
  return u.adEnabled ? "Enabled" : "Disabled";
}

function sortValue(u: SortableUser, key: UserSortKey): string {
  switch (key) {
    case "displayName":
      return u.displayName;
    case "lastName":
      return u.lastName;
    case "username":
      return u.username;
    case "jobTitle":
      return u.jobTitle;
    case "department":
      return u.department?.name ?? "";
    case "ou":
      return u.organizationalUnit?.name ?? "";
    case "status":
      return userStatusLabel(u);
  }
}

const collator = new Intl.Collator("en", { sensitivity: "base", numeric: true });

/** Returns a new array; ties fall back to display name then username (always A–Z) so
 * the order is stable and predictable regardless of the server's order. */
export function sortUsers<T extends SortableUser>(users: readonly T[], key: UserSortKey, direction: SortDirection): T[] {
  const sign = direction === "asc" ? 1 : -1;
  return [...users].sort((a, b) => {
    const primary = collator.compare(sortValue(a, key), sortValue(b, key));
    if (primary !== 0) return primary * sign;
    return collator.compare(a.displayName, b.displayName) || collator.compare(a.username, b.username);
  });
}

/** Clicking the active column flips direction; clicking a new column starts ascending. */
export function nextSort(current: { key: UserSortKey; direction: SortDirection }, clicked: UserSortKey) {
  if (current.key === clicked) return { key: clicked, direction: current.direction === "asc" ? "desc" : "asc" } as const;
  return { key: clicked, direction: "asc" } as const;
}
