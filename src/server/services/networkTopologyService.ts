import { prisma } from "@/lib/prisma";
import { defaultUplinkFor, defaultVolumeFor, siteSwitchFor } from "@/lib/networkTopology";
import type { Prisma } from "@prisma/client";

type Db = Prisma.TransactionClient | typeof prisma;

/**
 * Reachability over the simulated network. Every resource hangs off its uplink
 * (NetworkResource.uplinkId), forming a tree rooted at the edge router. Traffic between two
 * points crosses every device on the tree path between them, so a down core switch cuts
 * off everything behind it — and nothing else. Nothing here is stored: it is recomputed
 * from resource status and service state on every call, so restoring a device restores
 * everything that depended on it at once.
 *
 * The monitoring probe and the organization-wide outage state look from the data center
 * (PROBE, the core switch the servers hang off). Employees look from their site switch.
 */
export const PROBE = "HQ-CORE-SW01";

export interface TopoNode {
  id: string;
  name: string;
  type: string;
  status: string;
  ipAddress: string;
  uplinkId: string | null;
  uplinkName: string | null;
  /** Forwards traffic / answers on the network itself. */
  up: boolean;
  /** Why it's down (null when up). */
  reason: string | null;
}

export interface PathResult {
  ok: boolean;
  /** The first device on the path that is down. */
  brokenAt: string | null;
  reason: string | null;
  hops: number;
}

const healthy = (s: { status: string; blocker: string | null }) => s.status === "Running" && !s.blocker;

export class Topology {
  readonly byName = new Map<string, TopoNode>();
  readonly byId = new Map<string, TopoNode>();
  constructor(nodes: TopoNode[]) {
    for (const n of nodes) {
      this.byName.set(n.name, n);
      this.byId.set(n.id, n);
    }
  }

  /** The node and its ancestors, nearest first. Guards against cycles. */
  chain(name: string): TopoNode[] {
    const out: TopoNode[] = [];
    let n = this.byName.get(name);
    const seen = new Set<string>();
    while (n && !seen.has(n.id)) {
      seen.add(n.id);
      out.push(n);
      n = n.uplinkId ? this.byId.get(n.uplinkId) : undefined;
    }
    return out;
  }

  /** Every device between two points (both ends included) must be up. */
  path(from: string, to: string): PathResult {
    const a = this.chain(from);
    const b = this.chain(to);
    if (!a.length || !b.length) return { ok: true, brokenAt: null, reason: null, hops: 1 };
    const inB = new Map(b.map((n, i) => [n.id, i]));
    let lcaA = a.findIndex((n) => inB.has(n.id));
    // Disconnected trees (shouldn't happen): treat as joined at both roots.
    if (lcaA < 0) lcaA = a.length - 1;
    const lcaB = inB.get(a[lcaA].id) ?? b.length - 1;
    const nodes = [...a.slice(0, lcaA + 1), ...b.slice(0, lcaB).reverse()];
    const broken = nodes.find((n) => !n.up);
    return { ok: !broken, brokenAt: broken?.name ?? null, reason: broken ? broken.reason : null, hops: Math.max(1, nodes.length - 1) };
  }

  /** From the data center (the monitoring probe). */
  fromProbe(name: string): PathResult {
    return this.byName.has(PROBE) ? this.path(PROBE, name) : this.path(this.chain(name).at(-1)?.name ?? name, name);
  }

  /** From a person's site (their access switch) to a resource. */
  fromSite(location: string | null | undefined, to: string): PathResult {
    return this.path(siteSwitchFor(location), to);
  }

  children(id: string) {
    return [...this.byId.values()].filter((n) => n.uplinkId === id);
  }
}

export async function loadTopology(db: Db = prisma): Promise<Topology> {
  const resources = await db.networkResource.findMany({ include: { services: true } });
  const nameById = new Map(resources.map((r) => [r.id, r.name]));
  return new Topology(
    resources.map((r) => {
      let reason: string | null = null;
      if (r.status === "Offline") reason = `${r.name} is offline.`;
      else if (r.type === "SWITCH") {
        const uplink = r.services.find((s) => s.name === "Uplink");
        if (uplink && !healthy(uplink)) reason = `${r.name}: ${uplink.displayName} is down.`;
      }
      return { id: r.id, name: r.name, type: r.type, status: r.status, ipAddress: r.ipAddress, uplinkId: r.uplinkId, uplinkName: r.uplinkId ? (nameById.get(r.uplinkId) ?? null) : null, up: !reason, reason };
    })
  );
}

/**
 * Writes the default uplinks and data-volume sizes for resources that have none yet.
 * Idempotent, so an existing database gains them on the next start without a reseed, and
 * an administrator's later changes are never overwritten.
 */
export async function ensureTopology(db: Db = prisma) {
  const resources = await db.networkResource.findMany();
  const idByName = new Map(resources.map((r) => [r.name, r.id]));
  for (const r of resources) {
    const data: Prisma.NetworkResourceUpdateInput = {};
    if (!r.uplinkId) {
      const parent = defaultUplinkFor(r.name);
      const parentId = parent ? idByName.get(parent) : undefined;
      if (parentId && parentId !== r.id) data.uplink = { connect: { id: parentId } };
    }
    if (r.diskCapacityGB == null) {
      const vol = defaultVolumeFor(r.type);
      if (vol) {
        data.diskCapacityGB = vol[0];
        data.diskSystemUsedGB = vol[1];
      }
    }
    if (Object.keys(data).length) await db.networkResource.update({ where: { id: r.id }, data });
  }
}
