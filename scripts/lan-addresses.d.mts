export function defaultRouteInterface(): string | null;
export function bonjourHostname(): string | null;
export function selectLanAddresses(
  interfaces: Record<string, { address: string; family: string | number; internal: boolean }[] | undefined>,
  routeInterface: string | null
): string[];
export function parseExtraOrigins(value: string | undefined): string[];
export function lanAddresses(): string[];
export function devOrigins(env?: Record<string, string | undefined>): string[];
