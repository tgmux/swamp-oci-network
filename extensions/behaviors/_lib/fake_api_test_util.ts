/**
 * An in-memory {@link NetworkApi} with ETags, delays before changes show, and
 * OCI's refusal to delete what is in use, and a runner for methods.
 *
 * @module
 */
import { createModelTestContext } from "jsr:@swamp-club/swamp-testing@0.20261223.98";
import type {
  Details,
  Live,
  NetworkApi,
  ResourceName,
  Service,
} from "./network.ts";

export const COMPARTMENT = "ocid1.compartment.oc1..test";
export type Store = Map<string, Record<string, unknown>>;

/** An error shaped like the SDK's OciError. */
export class FakeOciError extends Error {
  constructor(readonly statusCode: number, readonly serviceCode: string) {
    super(serviceCode);
  }
}

const DEFAULT_RULES = {
  ingressSecurityRules: [{
    source: "0.0.0.0/0",
    sourceType: "CIDR_BLOCK",
    protocol: "6",
    isStateless: false,
    tcpOptions: {
      destinationPortRange: { min: 22, max: 22 },
      sourcePortRange: null,
    },
    udpOptions: null,
    icmpOptions: null,
    description: null,
  }],
  egressSecurityRules: [{
    destination: "0.0.0.0/0",
    destinationType: "CIDR_BLOCK",
    protocol: "all",
    isStateless: false,
  }],
};

/** The fake service. Inspect `calls`; set `failNext` to inject an error. */
export class FakeApi implements NetworkApi {
  readonly region = "us-chicago-1";
  readonly pollMs = 0;
  readonly items = new Map<string, Live & { type: ResourceName }>();
  readonly etags = new Map<string, string>();
  readonly rules = new Map<string, Details[]>();
  readonly calls: { op: string; args: unknown[] }[] = [];
  readonly failNext = new Map<string, Error>();
  closed = 0;
  private n = 0;

  private tick(op: string, ...args: unknown[]) {
    this.calls.push({ op, args: structuredClone(args) });
    const e = this.failNext.get(op);
    this.failNext.delete(op);
    if (e) throw e;
  }
  ops(op: string) {
    return this.calls.filter((c) => c.op === op);
  }
  private at(type: ResourceName, id: string) {
    const v = this.items.get(id);
    if (!v || v.type !== type) {
      throw new FakeOciError(404, "NotAuthorizedOrNotFound");
    }
    return v;
  }
  private put(type: ResourceName, details: Details): Live {
    const id = `ocid1.${type.toLowerCase()}.oc1..${++this.n}`;
    const item = {
      ...details,
      id,
      type,
      lifecycleState: "PROVISIONING",
      timeCreated: new Date("2026-12-27T00:00:00Z"),
      freeformTags: details.freeformTags ?? {},
    } as unknown as Live & { type: ResourceName };
    this.items.set(id, item);
    this.etags.set(id, `etag-${this.n}`);
    return item;
  }
  close() {
    this.closed++;
  }
  // deno-lint-ignore require-await
  async list(type: ResourceName, compartmentId: string, vcnId?: string) {
    this.tick("list", type, compartmentId, vcnId);
    return [...this.items.values()].filter((i) =>
      i.type === type && i.compartmentId === compartmentId &&
      (!vcnId || i.vcnId === vcnId)
    );
  }
  // deno-lint-ignore require-await
  async get(type: ResourceName, id: string) {
    this.tick("get", type, id);
    const v = this.at(type, id);
    const item = structuredClone(v);
    // A change shows on the look after it.
    if (v.lifecycleState === "PROVISIONING") v.lifecycleState = "AVAILABLE";
    if (v.lifecycleState === "TERMINATING") v.lifecycleState = "TERMINATED";
    // Like the real API, which drops an internet gateway's ETag.
    return {
      item,
      etag: type === "InternetGateway" ? undefined : this.etags.get(id),
    };
  }
  // deno-lint-ignore require-await
  async create(type: ResourceName, details: Details) {
    this.tick("create", type, details);
    const item = this.put(type, details);
    if (type === "Vcn") {
      const own = {
        compartmentId: item.compartmentId,
        vcnId: item.id,
        displayName: "Default",
      };
      item.defaultRouteTableId =
        this.put("RouteTable", { ...own, routeRules: [] }).id;
      item.defaultSecurityListId =
        this.put("SecurityList", { ...own, ...DEFAULT_RULES }).id;
    }
    if (type === "ServiceGateway") item.blockTraffic = false;
    return structuredClone(item);
  }
  // deno-lint-ignore require-await
  async update(
    type: ResourceName,
    id: string,
    details: Details,
    ifMatch?: string,
  ) {
    this.tick("update", type, id, details);
    const v = this.at(type, id);
    if (type !== "InternetGateway" && ifMatch !== this.etags.get(id)) {
      throw new FakeOciError(412, "NoEtagMatch");
    }
    Object.assign(v, details);
    this.etags.set(id, `etag-${++this.n}`);
  }
  // deno-lint-ignore require-await
  async delete(type: ResourceName, id: string) {
    this.tick("delete", type, id);
    const v = this.at(type, id);
    const used = [...this.items.values()].some((i) =>
      i.lifecycleState !== "TERMINATED" && i.displayName !== "Default" &&
      (i.vcnId === id ||
        (i.routeRules as { networkEntityId: string }[] | undefined)
          ?.some((r) => r.networkEntityId === id))
    );
    if (used) throw new FakeOciError(409, "Conflict");
    v.lifecycleState = "TERMINATING";
  }
  // deno-lint-ignore require-await
  async listServices(): Promise<Service[]> {
    this.tick("listServices");
    return [
      {
        id: "svc-os",
        name: "ORD Object Storage",
        cidrBlock: "oci-ord-objectstorage",
      },
      {
        id: "svc-all",
        name: "All ORD Services",
        cidrBlock: "all-ord-services-in-oracle-services-network",
      },
    ];
  }
  // deno-lint-ignore require-await
  async listNsgRules(id: string) {
    this.tick("listNsgRules", id);
    return structuredClone(this.rules.get(id) ?? []);
  }
  // deno-lint-ignore require-await
  async addNsgRules(id: string, rules: Details[]) {
    this.tick("addNsgRules", id, rules);
    this.rules.set(id, [
      ...this.rules.get(id) ?? [],
      ...rules.map((r) => ({ ...r, id: `rule-${++this.n}` })),
    ]);
  }
  // deno-lint-ignore require-await
  async updateNsgRules(id: string, rules: Details[]) {
    this.tick("updateNsgRules", id, rules);
    this.rules.set(
      id,
      this.rules.get(id)!.map((r) => rules.find((u) => u.id === r.id) ?? r),
    );
  }
  // deno-lint-ignore require-await
  async removeNsgRules(id: string, ids: string[]) {
    this.tick("removeNsgRules", id, ids);
    this.rules.set(
      id,
      this.rules.get(id)!.filter((r) => !ids.includes(r.id as string)),
    );
  }
}

/** Run a method as swamp would: arguments and state go through the schemas. */
export async function run(
  // deno-lint-ignore no-explicit-any
  behavior: any,
  api: FakeApi,
  method: string,
  globalArgs: Record<string, unknown>,
  args: Record<string, unknown> = {},
  store: Store = new Map(),
) {
  const t = createModelTestContext({
    globalArgs: behavior.globalArguments.parse({
      compartmentId: COMPARTMENT,
      ...globalArgs,
    }),
    methodName: method,
  });
  let state: Record<string, unknown> | undefined;
  const m = behavior.methods[method];
  await m.execute({ ...m.arguments.parse(args), _api: api }, {
    ...t.context,
    readResource: (name: string) => Promise.resolve(store.get(name) ?? null),
    writeResource: (spec: string, name: string, data: unknown) => {
      state = behavior.resources[spec].schema.parse(data);
      store.set(name, state!);
      return Promise.resolve({ name });
    },
  });
  // deno-lint-ignore no-explicit-any
  return { state: state as any, store };
}
