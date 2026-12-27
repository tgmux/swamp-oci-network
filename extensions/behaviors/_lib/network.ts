/**
 * The networking calls the behaviors make: a narrow {@link NetworkApi} over
 * the official SDK, so tests can pass a fake.
 *
 * @module
 */
import type * as common from "npm:oci-common@2.149.0";
import * as core from "npm:oci-core@2.149.0";
import {
  abortable,
  type Credentials,
  retryConfiguration,
  throttleRetryConfiguration,
} from "./oci.ts";

/** A networking resource as OCI returns it. */
export interface Live {
  id: string;
  compartmentId: string;
  displayName?: string;
  vcnId?: string;
  lifecycleState: string;
  timeCreated?: unknown;
  freeformTags?: Record<string, string>;
  // deno-lint-ignore no-explicit-any
  [field: string]: any;
}

/** Fields of a create or update request. */
export type Details = Record<string, unknown>;

/** The SDK's name for each resource, its plural and its id parameter. */
export const RESOURCES = {
  Vcn: ["Vcns", "vcnId"],
  Subnet: ["Subnets", "subnetId"],
  InternetGateway: ["InternetGateways", "igId"],
  NatGateway: ["NatGateways", "natGatewayId"],
  ServiceGateway: ["ServiceGateways", "serviceGatewayId"],
  RouteTable: ["RouteTables", "rtId"],
  SecurityList: ["SecurityLists", "securityListId"],
  NetworkSecurityGroup: ["NetworkSecurityGroups", "networkSecurityGroupId"],
} as const;
export type ResourceName = keyof typeof RESOURCES;

/** An Oracle service a service gateway can reach. */
export interface Service {
  id: string;
  name: string;
  cidrBlock: string;
}

/**
 * The networking calls, against one region. Errors are the SDK's
 * (`statusCode`, `serviceCode`).
 */
export interface NetworkApi {
  readonly region: string;
  /** Wait between looks at a changing resource; tests make it 0. */
  readonly pollMs?: number;
  /** Release the client; called when a method ends. */
  close?(): void;
  /** Every resource of that type in the compartment, in one VCN if given. */
  list(
    type: ResourceName,
    compartmentId: string,
    vcnId?: string,
  ): Promise<Live[]>;
  get(type: ResourceName, id: string): Promise<{ item: Live; etag?: string }>;
  create(type: ResourceName, details: Details): Promise<Live>;
  update(
    type: ResourceName,
    id: string,
    details: Details,
    ifMatch?: string,
  ): Promise<void>;
  delete(type: ResourceName, id: string, ifMatch?: string): Promise<void>;
  listServices(): Promise<Service[]>;
  listNsgRules(nsgId: string): Promise<Details[]>;
  addNsgRules(nsgId: string, rules: Details[]): Promise<void>;
  updateNsgRules(nsgId: string, rules: Details[]): Promise<void>;
  removeNsgRules(nsgId: string, ruleIds: string[]): Promise<void>;
}

/** The most rules OCI takes in one NSG call. */
const NSG_BATCH = 25;

function batches<T>(items: T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += NSG_BATCH) {
    out.push(items.slice(i, i + NSG_BATCH));
  }
  return out;
}

/** The real SDK in `region`, authenticated with `credentials`. */
export function sdkApi(
  credentials: Credentials,
  region: string,
  signal: AbortSignal,
): NetworkApi {
  const client = new core.VirtualNetworkClient(
    { authenticationDetailsProvider: credentials.provider },
    {
      httpOptions: { signal },
      retryConfiguration: retryConfiguration(signal),
      // The default breaker keeps statistics on timers; one method call
      // gains nothing from it.
      circuitBreaker: { noCircuit: true } as unknown as common.CircuitBreaker,
    },
  );
  client.regionId = region;
  // The SDK names its calls by one rule: getVcn, createVcn, listVcns.
  // deno-lint-ignore no-explicit-any
  const call = (name: string, request: Details): Promise<any> =>
    abortable(
      // deno-lint-ignore no-explicit-any
      () => (client as any)[name](request),
      signal,
    );
  // Fresh per call: the throttle rules keep state between attempts.
  const once = () => ({
    retryConfiguration: throttleRetryConfiguration(signal),
  });
  const field = (type: ResourceName) => type[0].toLowerCase() + type.slice(1);
  const all = async <T>(name: string, request: Details): Promise<T[]> => {
    const items: T[] = [];
    let page: string | undefined;
    do {
      const r = await call(name, { ...request, page });
      items.push(...r.items);
      page = r.opcNextPage || undefined;
    } while (page);
    return items;
  };
  return {
    region,
    close: () => client.close(),
    list: (type, compartmentId, vcnId) =>
      all(`list${RESOURCES[type][0]}`, {
        compartmentId,
        ...(vcnId ? { vcnId } : {}),
      }),
    get: async (type, id) => {
      const r = await call(`get${type}`, { [RESOURCES[type][1]]: id });
      return {
        item: r[field(type)],
        // As seen live: OCI answers each read of an unchanged internet
        // gateway with another ETag, and then refuses it with a 412.
        etag: type === "InternetGateway" ? undefined : r.etag,
      };
    },
    create: async (type, details) =>
      (await call(`create${type}`, {
        [`create${type}Details`]: details,
        ...once(),
      }))[field(type)],
    update: async (type, id, details, ifMatch) => {
      await call(`update${type}`, {
        [RESOURCES[type][1]]: id,
        [`update${type}Details`]: details,
        ifMatch,
        ...once(),
      });
    },
    delete: async (type, id, ifMatch) => {
      await call(`delete${type}`, {
        [RESOURCES[type][1]]: id,
        ifMatch,
        ...once(),
      });
    },
    listServices: () => all("listServices", {}),
    listNsgRules: (networkSecurityGroupId) =>
      all("listNetworkSecurityGroupSecurityRules", { networkSecurityGroupId }),
    addNsgRules: async (networkSecurityGroupId, rules) => {
      for (const securityRules of batches(rules)) {
        await call("addNetworkSecurityGroupSecurityRules", {
          networkSecurityGroupId,
          addNetworkSecurityGroupSecurityRulesDetails: { securityRules },
          ...once(),
        });
      }
    },
    updateNsgRules: async (networkSecurityGroupId, rules) => {
      for (const securityRules of batches(rules)) {
        await call("updateNetworkSecurityGroupSecurityRules", {
          networkSecurityGroupId,
          updateNetworkSecurityGroupSecurityRulesDetails: { securityRules },
          ...once(),
        });
      }
    },
    removeNsgRules: async (networkSecurityGroupId, ruleIds) => {
      for (const securityRuleIds of batches(ruleIds)) {
        await call("removeNetworkSecurityGroupSecurityRules", {
          networkSecurityGroupId,
          removeNetworkSecurityGroupSecurityRulesDetails: { securityRuleIds },
          ...once(),
        });
      }
    },
  };
}
