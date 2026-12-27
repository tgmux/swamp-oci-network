/**
 * Firewall rules as definitions write them, to and from OCI's form, for
 * security lists and network security groups.
 *
 * @module
 */
import { z } from "npm:zod@4";
import type { Details } from "./network.ts";

const PORTS = z.string().regex(
  /^\d{1,5}(-\d{1,5})?$/,
  'Ports are one port or a range, such as "443" or "8000-8080"',
);
const RuleShape = {
  protocol: z.string().regex(
    /^(all|tcp|udp|icmp|icmpv6|\d{1,3})$/,
    "protocol is all, tcp, udp, icmp, icmpv6 or an IP protocol number",
  ),
  ports: PORTS.optional().describe(
    "Destination port or range, for tcp and udp. All ports when omitted.",
  ),
  sourcePorts: PORTS.optional().describe("Source port or range; rarely set."),
  icmpType: z.number().int().min(0).max(255).optional(),
  icmpCode: z.number().int().min(0).max(255).optional(),
  stateless: z.boolean().optional().describe("Default false."),
  description: z.string().max(255).optional(),
};
const PEER =
  "A CIDR block, a service CIDR label (a gateway's serviceCidr), or, in an NSG, the OCID of an NSG.";

export const IngressRule = z.object({
  source: z.string().min(1).describe(PEER),
  ...RuleShape,
});
export const EgressRule = z.object({
  destination: z.string().min(1).describe(PEER),
  ...RuleShape,
});
export type Ingress = z.infer<typeof IngressRule>;
export type Egress = z.infer<typeof EgressRule>;

const NUMBERS: Record<string, string> = {
  icmp: "1",
  tcp: "6",
  udp: "17",
  icmpv6: "58",
};
const NAMES = Object.fromEntries(
  Object.entries(NUMBERS).map(([name, number]) => [number, name]),
);

/** Whether a rule's or route's peer is a CIDR, a service or an NSG. */
export function peerType(peer: string): string {
  if (peer.startsWith("ocid1.networksecuritygroup.")) {
    return "NETWORK_SECURITY_GROUP";
  }
  return peer.includes("/") ? "CIDR_BLOCK" : "SERVICE_CIDR_BLOCK";
}

function range(ports: string): { min: number; max: number } {
  const [min, max = min] = ports.split("-").map(Number);
  if (min < 1 || max > 65535 || min > max) {
    throw new Error(`"${ports}" is not a port or an ascending range`);
  }
  return { min, max };
}

/** A rule in OCI's form. */
export function toOci(rule: Ingress | Egress): Details {
  const [side, peer] = "source" in rule
    ? ["source", rule.source]
    : ["destination", rule.destination];
  const protocol = NUMBERS[rule.protocol] ?? rule.protocol;
  const name = NAMES[protocol];
  const about = `Rule for ${peer}`;
  const hasPorts = rule.ports !== undefined || rule.sourcePorts !== undefined;
  if (hasPorts && name !== "tcp" && name !== "udp") {
    throw new Error(`${about}: ports go with protocol tcp or udp`);
  }
  const hasIcmp = rule.icmpType !== undefined || rule.icmpCode !== undefined;
  if (hasIcmp && name !== "icmp" && name !== "icmpv6") {
    throw new Error(`${about}: icmpType goes with protocol icmp or icmpv6`);
  }
  if (rule.icmpCode !== undefined && rule.icmpType === undefined) {
    throw new Error(`${about}: icmpCode needs icmpType`);
  }
  return {
    [side]: peer,
    [`${side}Type`]: peerType(peer),
    protocol,
    isStateless: rule.stateless ?? false,
    ...(rule.description ? { description: rule.description } : {}),
    ...(hasPorts
      ? {
        [`${name}Options`]: {
          ...(rule.ports ? { destinationPortRange: range(rule.ports) } : {}),
          ...(rule.sourcePorts
            ? { sourcePortRange: range(rule.sourcePorts) }
            : {}),
        },
      }
      : {}),
    ...(hasIcmp
      ? {
        icmpOptions: {
          type: rule.icmpType,
          ...(rule.icmpCode === undefined ? {} : { code: rule.icmpCode }),
        },
      }
      : {}),
  };
}

/** An OCI rule as a definition would write it. */
// deno-lint-ignore no-explicit-any
export function fromOci(r: any, side: "source" | "destination") {
  const text = (p?: { min: number; max: number } | null) =>
    p ? (p.min === p.max ? `${p.min}` : `${p.min}-${p.max}`) : undefined;
  const options = r.tcpOptions ?? r.udpOptions;
  const rule: Details = {
    [side]: r[side],
    protocol: NAMES[r.protocol] ?? r.protocol,
    ports: text(options?.destinationPortRange),
    sourcePorts: text(options?.sourcePortRange),
    icmpType: r.icmpOptions?.type,
    icmpCode: r.icmpOptions?.code ?? undefined,
    stateless: r.isStateless || undefined,
    description: r.description || undefined,
  };
  return Object.fromEntries(
    Object.entries(rule).filter(([, v]) => v !== undefined),
  ) as unknown as Ingress & Egress;
}

/** What a rule allows, its description aside, as a comparable string. */
export function ruleKey(rule: Ingress | Egress): string {
  const side = "source" in rule ? "source" : "destination";
  const { description: _, ...rest } = fromOci(toOci(rule), side);
  return JSON.stringify([side, ...Object.entries(rest).sort()]);
}

/** True when both lists hold the same rules, in any order. */
export function sameRules(
  a: (Ingress | Egress)[],
  b: (Ingress | Egress)[],
): boolean {
  const flat = (rules: (Ingress | Egress)[]) =>
    [...new Set(rules.map((r) => ruleKey(r) + (r.description ?? "")))]
      .sort().join("\n");
  return flat(a) === flat(b);
}
