/**
 * A network security group of an OCI VCN: firewall rules for the network
 * interfaces put in it.
 *
 * @module
 */
import { z } from "npm:zod@4";
import {
  argumentsCheck,
  CommonArgsShape,
  CommonStateShape,
  create,
  type Ctx,
  DeleteArgs,
  DISPLAY_NAME,
  type Injected,
  type Kind,
  NoArgs,
  remove,
  sync,
  update,
} from "./_lib/resource.ts";
import type { Details, Live, NetworkApi } from "./_lib/network.ts";
import {
  EgressRule,
  fromOci,
  IngressRule,
  ruleKey,
  sameRules,
  toOci,
} from "./_lib/rules.ts";

const GlobalArgsSchema = z.object({
  ...CommonArgsShape,
  vcnId: z.string().min(1).describe("OCID of the VCN it belongs to."),
  displayName: DISPLAY_NAME.describe(
    "Display name, by which an existing one is found. Must be unique among its kind in the VCN.",
  ),
  ingress: z.array(IngressRule).describe(
    "All the traffic allowed in; update removes any other rule. [] allows none.",
  ),
  egress: z.array(EgressRule).describe(
    "All the traffic allowed out; update removes any other rule. [] allows none.",
  ),
});
type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

const StateSchema = z.object({
  ...CommonStateShape,
  resourceType: z.string(),
  vcnId: z.string(),
  ingress: z.array(IngressRule).optional(),
  egress: z.array(EgressRule).optional(),
});

const readable = (r: Details) =>
  fromOci(r, r.direction === "INGRESS" ? "source" : "destination");

const split = (rules: Details[]) => ({
  ingress: rules.filter((r) => r.direction === "INGRESS").map(readable),
  egress: rules.filter((r) => r.direction === "EGRESS").map(readable),
});

/** Bring the rules in line: new ones are added before old ones go. */
async function applyRules(
  g: GlobalArgs,
  live: Live,
  drift: string[],
  api: NetworkApi,
): Promise<void> {
  if (!drift.includes("ingress") && !drift.includes("egress")) return;
  const wanted = new Map<string, Details>();
  for (const r of g.ingress) {
    wanted.set(ruleKey(r), { direction: "INGRESS", ...toOci(r) });
  }
  for (const r of g.egress) {
    wanted.set(ruleKey(r), { direction: "EGRESS", ...toOci(r) });
  }
  const relabel: Details[] = [];
  const stale: string[] = [];
  for (const r of await api.listNsgRules(live.id)) {
    const rule = readable(r);
    const want = wanted.get(ruleKey(rule));
    if (!want) {
      stale.push(r.id as string);
      continue;
    }
    wanted.delete(ruleKey(rule));
    if ((want.description ?? "") !== (rule.description ?? "")) {
      relabel.push({ description: "", ...want, id: r.id });
    }
  }
  if (wanted.size) await api.addNsgRules(live.id, [...wanted.values()]);
  if (relabel.length) await api.updateNsgRules(live.id, relabel);
  if (stale.length) await api.removeNsgRules(live.id, stale);
}

const KIND: Kind<GlobalArgs> = {
  label: "NSG",
  spec: "nsg",
  type: () => "NetworkSecurityGroup",
  extra: ["ingress", "egress"],
  drift: async (g, live, api) => {
    const { ingress, egress } = split(await api.listNsgRules(live.id));
    return [
      ...(sameRules(g.ingress, ingress) ? [] : ["ingress"]),
      ...(sameRules(g.egress, egress) ? [] : ["egress"]),
    ];
  },
  createDetails: (g) => {
    // The rules go in after the group exists; refuse bad ones before.
    [...g.ingress, ...g.egress].forEach(toOci);
    return {};
  },
  updateDetails: () => ({}),
  applyExtra: applyRules,
  state: async (live, api) => split(await api.listNsgRules(live.id)),
};

/** The NSG behavior. */
export const behavior = {
  type: "@dodgy-cloud/oci-network/nsg",
  version: "2026.12.27.1",
  globalArguments: GlobalArgsSchema,
  resources: {
    nsg: {
      description: "The NSG's live state and drift",
      schema: StateSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
  },
  checks: { "arguments": argumentsCheck },
  methods: {
    create: {
      description:
        "Create the NSG; one that already exists is adopted as it is (run update to apply the settings)",
      arguments: NoArgs,
      execute: (args: Injected, context: Ctx<GlobalArgs>) =>
        create(KIND, args, context),
    },
    update: {
      description: "Apply the settings that differ",
      arguments: NoArgs,
      execute: (args: Injected, context: Ctx<GlobalArgs>) =>
        update(KIND, args, context),
    },
    delete: {
      description: "Delete the NSG; OCI refuses while something still uses it",
      arguments: DeleteArgs,
      execute: (
        args: z.infer<typeof DeleteArgs> & Injected,
        context: Ctx<GlobalArgs>,
      ) => remove(KIND, args, context),
    },
    sync: {
      description:
        "Refresh the stored state and drift; records not_found when there is none",
      arguments: NoArgs,
      execute: (args: Injected, context: Ctx<GlobalArgs>) =>
        sync(KIND, args, context),
    },
  },
};
