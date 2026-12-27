/**
 * A route table of an OCI VCN: where its subnets send traffic that leaves the
 * VCN.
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
import { peerType } from "./_lib/rules.ts";

const Route = z.object({
  destination: z.string().min(1).describe(
    "A CIDR block, or the serviceCidr of a service gateway.",
  ),
  gatewayId: z.string().min(1).describe(
    "OCID of the gateway (or other network entity) the traffic goes to.",
  ),
  description: z.string().max(255).optional(),
});
type Route = z.infer<typeof Route>;

const toOci = (r: Route) => ({
  destination: r.destination,
  destinationType: peerType(r.destination),
  networkEntityId: r.gatewayId,
  ...(r.description ? { description: r.description } : {}),
});

/** The routes someone set; OCI adds the LOCAL ones by itself. */
function routesOf(live: Live): Route[] {
  // deno-lint-ignore no-explicit-any
  return (live.routeRules as any[]).filter((r) => r.routeType !== "LOCAL")
    .map((r) => ({
      destination: r.destination ?? r.cidrBlock,
      gatewayId: r.networkEntityId,
      ...(r.description ? { description: r.description } : {}),
    }));
}

const flat = (routes: Route[]) =>
  routes.map((r) => [r.destination, r.gatewayId, r.description ?? ""].join("|"))
    .sort().join("\n");

const GlobalArgsSchema = z.object({
  ...CommonArgsShape,
  vcnId: z.string().min(1).describe("OCID of the VCN it belongs to."),
  displayName: DISPLAY_NAME.optional().describe(
    "Display name, by which an existing one is found. Required unless useVcnDefault; with it, the name to give the default.",
  ),
  useVcnDefault: z.boolean().optional().describe(
    "Manage the route table the VCN was created with instead of a separate one. create adopts it; update applies the rules. It cannot be deleted.",
  ),
  routes: z.array(Route).max(200).describe(
    "All the table's routes; update removes any others.",
  ),
});
type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

const StateSchema = z.object({
  ...CommonStateShape,
  resourceType: z.string(),
  vcnId: z.string(),
  routes: z.array(Route).optional(),
});

const KIND: Kind<GlobalArgs> = {
  label: "route table",
  spec: "routeTable",
  type: () => "RouteTable",
  vcnDefault: "defaultRouteTableId",
  drift: (g, live) => flat(g.routes) === flat(routesOf(live)) ? [] : ["routes"],
  createDetails: (g) => ({ routeRules: g.routes.map(toOci) }),
  updateDetails: (g, drift) =>
    drift.includes("routes") ? { routeRules: g.routes.map(toOci) } : {},
  state: (live) => ({ routes: routesOf(live) }),
};

/** The route table behavior. */
export const behavior = {
  type: "@dodgy-cloud/oci-network/route-table",
  version: "2026.12.27.1",
  globalArguments: GlobalArgsSchema,
  resources: {
    routeTable: {
      description: "The route table's live state and drift",
      schema: StateSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
  },
  checks: { "arguments": argumentsCheck },
  methods: {
    create: {
      description:
        "Create the route table; one that already exists is adopted as it is (run update to apply the settings)",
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
        "Delete the route table; OCI refuses while something still uses it",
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
