/**
 * An OCI virtual cloud network. OCI makes a default route table and security
 * list with it; the latter allows SSH from anywhere until a security-list
 * behavior with `useVcnDefault` replaces its rules.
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
  displayName: DISPLAY_NAME.describe(
    "Display name, by which an existing one is found. Must be unique among its kind in the compartment.",
  ),
  cidrBlocks: z.array(z.string()).min(1).describe(
    "IPv4 CIDR blocks, e.g. 10.20.0.0/16. Fixed at creation.",
  ),
  dnsLabel: DNS_LABEL.optional().describe(
    "DNS label, for names under <label>.oraclevcn.com. Fixed at creation.",
  ),
});
type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

const StateSchema = z.object({
  ...CommonStateShape,
  resourceType: z.string(),
  cidrBlocks: z.array(z.string()).optional(),
  dnsLabel: z.string().optional(),
  vcnDomainName: z.string().optional(),
  defaultRouteTableId: z.string().optional(),
  defaultSecurityListId: z.string().optional(),
  defaultDhcpOptionsId: z.string().optional(),
});

const KIND: Kind<GlobalArgs> = {
  label: "VCN",
  spec: "vcn",
  type: () => "Vcn",
  fixed: ["cidrBlocks", "dnsLabel"],
  drift: (g, live) => {
    const drift: string[] = [];
    if (
      [...g.cidrBlocks].sort().join() !== [...live.cidrBlocks].sort().join()
    ) drift.push("cidrBlocks");
    if (
      g.dnsLabel && g.dnsLabel.toLowerCase() !== live.dnsLabel?.toLowerCase()
    ) drift.push("dnsLabel");
    return drift;
  },
  createDetails: (g) => ({ cidrBlocks: g.cidrBlocks, dnsLabel: g.dnsLabel }),
  updateDetails: () => ({}),
  state: (live) => ({
    cidrBlocks: live.cidrBlocks,
    dnsLabel: live.dnsLabel,
    vcnDomainName: live.vcnDomainName,
    defaultRouteTableId: live.defaultRouteTableId,
    defaultSecurityListId: live.defaultSecurityListId,
    defaultDhcpOptionsId: live.defaultDhcpOptionsId,
  }),
};

/** The VCN behavior. */
export const behavior = {
  type: "@dodgy-cloud/oci-network/vcn",
  version: "2026.12.27.1",
  globalArguments: GlobalArgsSchema,
  resources: {
    vcn: {
      description: "The VCN's live state and drift",
      schema: StateSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
  },
  checks: { "arguments": argumentsCheck },
  methods: {
    create: {
      description:
        "Create the VCN; one that already exists is adopted as it is (run update to apply the settings)",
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
      description: "Delete the VCN; OCI refuses while something still uses it",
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
