/**
 * A security list of an OCI VCN: firewall rules for every network interface
 * in the subnets that use it.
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
import type { Live } from "./_lib/network.ts";
import {
  EgressRule,
  fromOci,
  IngressRule,
  sameRules,
  toOci,
} from "./_lib/rules.ts";

const rulesOf = (live: Live) => ({
  ingress: (live.ingressSecurityRules as unknown[])
    .map((r) => fromOci(r, "source")),
  egress: (live.egressSecurityRules as unknown[])
    .map((r) => fromOci(r, "destination")),
});

const GlobalArgsSchema = z.object({
  ...CommonArgsShape,
  vcnId: z.string().min(1).describe("OCID of the VCN it belongs to."),
  displayName: DISPLAY_NAME.optional().describe(
    "Display name, by which an existing one is found. Required unless useVcnDefault; with it, the name to give the default.",
  ),
  useVcnDefault: z.boolean().optional().describe(
    "Manage the security list the VCN was created with instead of a separate one. create adopts it; update applies the rules. It cannot be deleted.",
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

const KIND: Kind<GlobalArgs> = {
  label: "security list",
  spec: "securityList",
  type: () => "SecurityList",
  vcnDefault: "defaultSecurityListId",
  drift: (g, live) => {
    const { ingress, egress } = rulesOf(live);
    return [
      ...(sameRules(g.ingress, ingress) ? [] : ["ingress"]),
      ...(sameRules(g.egress, egress) ? [] : ["egress"]),
    ];
  },
  createDetails: (g) => ({
    ingressSecurityRules: g.ingress.map(toOci),
    egressSecurityRules: g.egress.map(toOci),
  }),
  updateDetails: (g, drift) => ({
    ingressSecurityRules: drift.includes("ingress")
      ? g.ingress.map(toOci)
      : undefined,
    egressSecurityRules: drift.includes("egress")
      ? g.egress.map(toOci)
      : undefined,
  }),
  state: rulesOf,
};

/** The security list behavior. */
export const behavior = {
  type: "@dodgy-cloud/oci-network/security-list",
  version: "2026.12.27.1",
  globalArguments: GlobalArgsSchema,
  resources: {
    securityList: {
      description: "The security list's live state and drift",
      schema: StateSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
  },
  checks: { "arguments": argumentsCheck },
  methods: {
    create: {
      description:
        "Create the security list; one that already exists is adopted as it is (run update to apply the settings)",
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
      description:
        "Delete the security list; OCI refuses while something still uses it",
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
