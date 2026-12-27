/**
 * A way out of an OCI VCN: an internet gateway, a NAT gateway (outbound
 * only) or a service gateway (Oracle services, without the internet).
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
import type {
  Details,
  Live,
  NetworkApi,
  ResourceName,
  Service,
} from "./_lib/network.ts";

const TYPES: Record<string, ResourceName> = {
  internet: "InternetGateway",
  nat: "NatGateway",
  service: "ServiceGateway",
};

const GlobalArgsSchema = z.object({
  ...CommonArgsShape,
  vcnId: z.string().min(1).describe("OCID of the VCN it belongs to."),
  kind: z.enum(["internet", "nat", "service"]).describe(
    "internet: both ways, for public addresses. nat: outbound only. service: Oracle services only.",
  ),
  displayName: DISPLAY_NAME.describe(
    "Display name, by which an existing one is found. Must be unique among its kind in the VCN.",
  ),
  enabled: z.boolean().default(true).describe(
    "Whether an internet or NAT gateway passes traffic. Not for service gateways.",
  ),
  services: z.enum(["all", "object-storage"]).default("all").describe(
    "Which Oracle services a service gateway reaches.",
  ),
});
type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

const StateSchema = z.object({
  ...CommonStateShape,
  resourceType: z.string(),
  vcnId: z.string(),
  enabled: z.boolean().optional(),
  natIp: z.string().optional().describe(
    "The public address traffic through a NAT gateway comes from.",
  ),
  serviceCidr: z.string().optional().describe(
    "What a route or rule names as destination to reach the services.",
  ),
});

const enabledOf = (live: Live): boolean => live.isEnabled ?? !live.blockTraffic;

/** The region's service of that sort, named by its CIDR label. */
async function serviceFor(
  services: GlobalArgs["services"],
  api: NetworkApi,
): Promise<Service> {
  const wanted = services === "all" ? /^all-/ : /^oci-.*-objectstorage$/;
  const found = (await api.listServices())
    .find((s) => wanted.test(s.cidrBlock));
  if (!found) throw new Error(`${api.region} offers no service "${services}"`);
  return found;
}

async function settings(g: GlobalArgs, api: NetworkApi): Promise<Details> {
  switch (g.kind) {
    case "internet":
      return { isEnabled: g.enabled };
    case "nat":
      return { blockTraffic: !g.enabled };
    case "service":
      return {
        services: [{ serviceId: (await serviceFor(g.services, api)).id }],
      };
  }
}

const KIND: Kind<GlobalArgs> = {
  label: "gateway",
  spec: "gateway",
  type: (g) => TYPES[g.kind],
  drift: async (g, live, api) => {
    if (g.kind === "service") {
      const want = await serviceFor(g.services, api);
      const have = (live.services as { serviceId: string }[])
        .map((s) => s.serviceId);
      return have.join() === want.id ? [] : ["services"];
    }
    return g.enabled === enabledOf(live) ? [] : ["enabled"];
  },
  createDetails: settings,
  updateDetails: (g, drift, api) =>
    drift.includes("enabled") || drift.includes("services")
      ? settings(g, api)
      : {},
  state: async (live, api) => {
    if (!live.services) return { enabled: enabledOf(live), natIp: live.natIp };
    const ids = (live.services as { serviceId: string }[])
      .map((s) => s.serviceId);
    return {
      serviceCidr: (await api.listServices())
        .find((s) => ids.includes(s.id))?.cidrBlock,
    };
  },
};

/** The gateway behavior. */
export const behavior = {
  type: "@dodgy-cloud/oci-network/gateway",
  version: "2026.12.27.1",
  globalArguments: GlobalArgsSchema,
  resources: {
    gateway: {
      description: "The gateway's live state and drift",
      schema: StateSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
  },
  checks: { "arguments": argumentsCheck },
  methods: {
    create: {
      description:
        "Create the gateway; one that already exists is adopted as it is (run update to apply the settings)",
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
        "Delete the gateway; OCI refuses while something still uses it",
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
