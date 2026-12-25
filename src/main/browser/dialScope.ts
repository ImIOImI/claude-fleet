// What a workspace's browser may reach beyond loopback and public addresses:
// the subnets of its owned Docker networks (allow) minus every address that
// lands on the Docker host (deny: each network's gateway).

import net from 'node:net';

import { OWNER_LABEL } from '../workspaceNetwork.js';
export { OWNER_LABEL };

export interface NetworkFact {
  id: string;
  name: string;
  labels: Record<string, string>;
  ipam: Array<{ subnet?: string; gateway?: string }>;
}

/** One attachment of the workspace container (inspect `NetworkSettings.Networks`). */
export interface AttachmentFact {
  name: string;
  networkId: string;
  gateway?: string;
  ipv6Gateway?: string;
}

export interface DialScope {
  allow: string[];
  deny: string[];
}

/** `a.b.c.d/n` or `x::/n` with a prefix in range; null otherwise. */
export function normalizeCidr(cidr: string): { addr: string; bits: number; family: 4 | 6 } | null {
  const m = /^([^/]+)\/(\d{1,3})$/.exec(cidr.trim());
  if (!m) return null;
  const family = net.isIP(m[1]);
  const bits = Number(m[2]);
  if (family === 4 && bits <= 32) return { addr: m[1], bits, family: 4 };
  if (family === 6 && bits <= 128) return { addr: m[1], bits, family: 6 };
  return null;
}

/** First host of an IPv4 subnet (Docker's default gateway); null for v6 or /31-/32. */
export function firstHostV4(addr: string, bits: number): string | null {
  if (bits > 30) return null;
  const n = addr.split('.').reduce((acc, o) => (acc << 8) + Number(o), 0) >>> 0;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  const first = ((n & mask) >>> 0) + 1;
  return [24, 16, 8, 0].map((s) => (first >>> s) & 0xff).join('.');
}

export function computeDialScope(workspaceId: string, attachments: AttachmentFact[], networks: NetworkFact[]): DialScope {
  const attachedIds = new Set(attachments.map((a) => a.networkId));
  const attachedNames = new Set(attachments.map((a) => a.name));
  const allow = new Set<string>();
  const deny = new Set<string>();
  for (const a of attachments) {
    for (const g of [a.gateway, a.ipv6Gateway]) if (g && net.isIP(g)) deny.add(g);
  }
  for (const n of networks) {
    if (n.labels[OWNER_LABEL] !== workspaceId) continue;
    if (!attachedIds.has(n.id) && !attachedNames.has(n.name)) continue;
    for (const c of n.ipam) {
      const cidr = c.subnet ? normalizeCidr(c.subnet) : null;
      if (!cidr) continue;
      allow.add(`${cidr.addr}/${cidr.bits}`);
      if (c.gateway && net.isIP(c.gateway)) deny.add(c.gateway);
      else if (cidr.family === 4) {
        const g = firstHostV4(cidr.addr, cidr.bits);
        if (g) deny.add(g);
      }
    }
  }
  return { allow: [...allow].sort(), deny: [...deny].sort() };
}
