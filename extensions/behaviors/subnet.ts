/**
 * A regional subnet of an OCI VCN, private unless `public` is set.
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
  DNS_LABEL,
  type Injected,
  type Kind,
  NoArgs,
  remove,
  sync,
  update,
} from "./_lib/resource.ts";

const GlobalArgsSchema = z.object({
  ...CommonArgsShape,
  vcnId: z.string().min(1).describe("OCID of the VCN it belongs to."),
  displayName: DISPLAY_NAME.describe(
    "Display name, by which an existing one is found. Must be unique among its kind in the VCN.",
  ),
  cidrBlock: z.string().min(1).describe(
    "IPv4 CIDR block, within the VCN's. Fixed at creation.",
  ),
  dnsLabel: DNS_LABEL.optional().describe(
    "DNS label, for host names in the subnet. Fixed at creation.",
  ),
  public: z.boolean().default(false).describe(
    "Whether its network interfaces may have public IP addresses. Fixed at creation.",
  ),
  routeTableId: z.string().optional().describe(
    "OCID of its route table. The VCN's default when omitted.",
  ),
  securityListIds: z.array(z.string()).min(1).max(5).optional().describe(
    "OCIDs of its security lists. The VCN's default when omitted.",
  ),
});
type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

const StateSchema = z.object({
  ...CommonStateShape,
  resourceType: z.string(),
  vcnId: z.string(),
  cidrBlock: z.string().optional(),
  dnsLabel: z.string().optional(),
  subnetDomainName: z.string().optional(),
  public: z.boolean().optional(),
  routeTableId: z.string().optional(),
  securityListIds: z.array(z.string()).optional(),
});

const KIND: Kind<GlobalArgs> = {
  label: "subnet",
  spec: "subnet",
  type: () => "Subnet",
  fixed: ["cidrBlock", "dnsLabel", "public"],
  drift: (g, live) => {
    const drift: string[] = [];
    if (g.cidrBlock !== live.cidrBlock) drift.push("cidrBlock");
    if (
      g.dnsLabel && g.dnsLabel.toLowerCase() !== live.dnsLabel?.toLowerCase()
    ) drift.push("dnsLabel");
    if (g.public === live.prohibitPublicIpOnVnic) drift.push("public");
    if (g.routeTableId && g.routeTableId !== live.routeTableId) {
      drift.push("routeTableId");
    }
    if (
      g.securityListIds &&
      [...g.securityListIds].sort().join() !==
        [...live.securityListIds ?? []].sort().join()
    ) drift.push("securityListIds");
    return drift;
  },
  createDetails: (g) => ({
    cidrBlock: g.cidrBlock,
    dnsLabel: g.dnsLabel,
    prohibitPublicIpOnVnic: !g.public,
    routeTableId: g.routeTableId,
    securityListIds: g.securityListIds,
  }),
  updateDetails: (g, drift) => ({
    routeTableId: drift.includes("routeTableId") ? g.routeTableId : undefined,
    securityListIds: drift.includes("securityListIds")
      ? g.securityListIds
      : undefined,
  }),
  state: (live) => ({
    cidrBlock: live.cidrBlock,
    dnsLabel: live.dnsLabel,
    subnetDomainName: live.subnetDomainName,
    public: !live.prohibitPublicIpOnVnic,
    routeTableId: live.routeTableId,
    securityListIds: live.securityListIds,
  }),
};

/** The subnet behavior. */
export const behavior = {
  type: "@dodgy-cloud/oci-network/subnet",
  version: "2026.12.27.1",
  globalArguments: GlobalArgsSchema,
  resources: {
    subnet: {
      description: "The subnet's live state and drift",
      schema: StateSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
  },
  checks: { "arguments": argumentsCheck },
  methods: {
    create: {
      description:
        "Create the subnet; one that already exists is adopted as it is (run update to apply the settings)",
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
        "Delete the subnet; OCI refuses while something still uses it",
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
