/**
 * What the networking behaviors share: credential arguments, finding a
 * resource, and create, update, delete and sync over a {@link Kind}.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { type Details, type Live, type NetworkApi, sdkApi } from "./network.ts";
import type { ResourceName } from "./network.ts";
import {
  abortableSleep,
  AUTH_TYPES,
  credentialsFrom,
  errorText,
  iso,
  statusOf,
  withoutNulls,
} from "./oci.ts";

/** Arguments every type takes: credentials, region and compartment. */
export const CommonArgsShape = {
  auth: z.enum(AUTH_TYPES).optional().describe(
    "How to authenticate: api_key (a config file profile, or the key arguments), security_token (a session from `oci session authenticate`), instance_principal or resource_principal. Defaults to OCI_CLI_AUTH, else api_key.",
  ),
  tenancyId: z.string().optional().describe(
    "Tenancy OCID for API key authentication. Set it with userId, fingerprint and privateKey, or leave all four out to use the OCI config file.",
  ),
  userId: z.string().optional().describe("User OCID the API key belongs to."),
  fingerprint: z.string().optional().describe(
    "Fingerprint of the API signing key.",
  ),
  privateKey: z.string().optional().meta({
    sensitive: true,
    description:
      "API signing private key (PEM). Wire with a vault.get(...) expression.",
  }),
  passphrase: z.string().optional().meta({
    sensitive: true,
    description: "Passphrase of privateKey, if it has one.",
  }),
  configFile: z.string().optional().describe(
    "OCI config file for api_key and security_token auth. Default ~/.oci/config.",
  ),
  profile: z.string().optional().describe(
    "Profile in the config file. Default DEFAULT.",
  ),
  region: z.string().regex(/^[a-z]{2}(-[a-z]+)+-[0-9]+$/).optional().describe(
    "Region the resource is in, e.g. us-chicago-1. Defaults to the profile's region or the instance's.",
  ),
  compartmentId: z.string().min(1).describe(
    "OCID of the compartment the resource is in.",
  ),
  freeformTags: z.record(z.string(), z.string()).optional().describe(
    "Free-form tags; when set, they replace all of the resource's free-form tags.",
  ),
};

/** A resource's display name. */
export const DISPLAY_NAME = z.string().min(1).max(255);
/** A DNS label of a VCN or subnet. */
export const DNS_LABEL = z.string().regex(
  /^[a-z][a-z0-9]{0,14}$/i,
  "DNS labels are 1-15 letters and digits, starting with a letter",
);

export type CommonGlobals =
  & {
    [K in keyof typeof CommonArgsShape]?: z.infer<typeof CommonArgsShape[K]>;
  }
  & {
    compartmentId: string;
    displayName?: string;
    vcnId?: string;
    useVcnDefault?: boolean;
  };

/** State every type records. */
export const CommonStateShape = {
  id: z.string().optional().describe(
    "OCID. Kept once the resource is gone, so that what refers to it can still be deleted.",
  ),
  name: z.string().describe("The name in the definition."),
  displayName: z.string().optional().describe("The live display name."),
  compartmentId: z.string(),
  region: z.string(),
  status: z.enum(["present", "not_found", "deleted"]),
  lifecycleState: z.string().optional(),
  timeCreated: z.string().optional(),
  freeformTags: z.record(z.string(), z.string()).optional(),
  drift: z.array(z.string()).describe("Settings that differ from the desired."),
  syncedAt: z.string(),
};

export const NoArgs = z.object({});
export const DeleteArgs = z.object({
  confirm: z.string().describe("The resource's display name, to confirm."),
});

/** The method context fields the behaviors use. */
export interface Ctx<G> {
  globalArgs: G;
  signal?: AbortSignal;
  logger?: {
    info: (msg: string, props?: Record<string, unknown>) => void;
    warning: (msg: string, props?: Record<string, unknown>) => void;
  };
  writeResource: (
    specName: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<{ name: string }>;
  readResource?: (name: string) => Promise<Record<string, unknown> | null>;
}

/** Tests pass an API through `_api`, which is in no arguments schema. */
export interface Injected {
  _api?: NetworkApi;
}

/** What sets one resource type apart. */
export interface Kind<G extends CommonGlobals> {
  /** Name in messages. */
  label: string;
  /** Resource spec and instance the state is stored under. */
  spec: string;
  type: (g: G) => ResourceName;
  /** Names of the settings that differ, tags and display name aside. */
  drift: (g: G, live: Live, api: NetworkApi) => Promise<string[]> | string[];
  /** Settings OCI fixes at creation. */
  fixed?: string[];
  createDetails: (g: G, api: NetworkApi) => Promise<Details> | Details;
  updateDetails: (
    g: G,
    drift: string[],
    api: NetworkApi,
  ) => Promise<Details> | Details;
  /** Settings kept outside the resource itself, such as an NSG's rules. */
  applyExtra?: (
    g: G,
    live: Live,
    drift: string[],
    api: NetworkApi,
  ) => Promise<void>;
  /** The settings {@link applyExtra} takes care of. */
  extra?: string[];
  /** The VCN field that names its own default resource of this type. */
  vcnDefault?: string;
  /** Type-specific state of the live resource. */
  state: (live: Live, api: NetworkApi) => Promise<Details> | Details;
}

/** Looks at a changing resource before giving up. */
const MAX_POLLS = 120;

const gone = (l: Live) =>
  l.lifecycleState === "TERMINATED" || l.lifecycleState === "TERMINATING";

function nameOf(g: CommonGlobals): string {
  if (g.displayName) return g.displayName;
  if (g.useVcnDefault) return "default";
  throw new Error("Set displayName (or useVcnDefault).");
}

/** Prefix an OCI error with what was being done. */
async function doing<T>(what: string, run: () => Promise<T> | T): Promise<T> {
  try {
    return await run();
  } catch (e) {
    throw new Error(`${what} failed: ${errorText(e)}`, { cause: e });
  }
}

/** Open the API, or use a test's, and close it when `run` ends. */
async function withApi<G extends CommonGlobals, T>(
  args: Injected,
  context: Ctx<G>,
  run: (api: NetworkApi) => Promise<T>,
): Promise<T> {
  let api = args._api;
  if (!api) {
    const g = context.globalArgs;
    const credentials = await credentialsFrom(g);
    const region = g.region ?? credentials.region;
    if (!region) {
      throw new Error("Set region: the credentials carry no region.");
    }
    api = sdkApi(
      credentials,
      region,
      context.signal ?? new AbortController().signal,
    );
  }
  try {
    return await run(api);
  } finally {
    try {
      api.close?.();
    } catch {
      // Closing is tidying up; the method's outcome stands.
    }
  }
}

/** The stored state, if it is of the resource the definition names. */
async function storedFor<G extends CommonGlobals>(
  kind: Kind<G>,
  context: Ctx<G>,
  api: NetworkApi,
): Promise<Record<string, unknown> | null> {
  const g = context.globalArgs;
  const s = await context.readResource?.(kind.spec) ?? null;
  return s && s.name === nameOf(g) && s.compartmentId === g.compartmentId &&
      s.region === api.region && s.vcnId === g.vcnId &&
      s.resourceType === kind.type(g)
    ? s
    : null;
}

/**
 * The live resource: the VCN's own default, the one last recorded, or the
 * one of that name. Display names are not unique in OCI, so a name that
 * several resources share is refused.
 */
async function find<G extends CommonGlobals>(
  kind: Kind<G>,
  context: Ctx<G>,
  api: NetworkApi,
): Promise<{ item: Live; etag?: string } | null> {
  const g = context.globalArgs;
  const type = kind.type(g);
  const name = nameOf(g);
  return await doing(`Reading ${kind.label} ${name}`, async () => {
    if (g.useVcnDefault) {
      const vcn = (await api.get("Vcn", g.vcnId!)).item;
      const id = vcn[kind.vcnDefault!];
      if (!id) throw new Error(`the VCN names no default ${kind.label}`);
      return await api.get(type, id);
    }
    const id = (await storedFor(kind, context, api))?.id;
    if (typeof id === "string") {
      try {
        const live = await api.get(type, id);
        if (!gone(live.item)) return live;
      } catch (e) {
        // Gone, or hidden: the listing below tells, as it fails when the
        // compartment cannot be read.
        if (statusOf(e) !== 404) throw e;
      }
    }
    const matches = (await api.list(type, g.compartmentId, g.vcnId))
      .filter((l) => l.displayName === name && !gone(l));
    if (matches.length > 1) {
      throw new Error(
        `${matches.length} resources have that name (${
          matches.map((m) => m.id).join(", ")
        }); rename all but one`,
      );
    }
    return matches.length ? await api.get(type, matches[0].id) : null;
  });
}

/** Look until the resource is AVAILABLE, or gone when `until` says so. */
async function settle<G extends CommonGlobals>(
  kind: Kind<G>,
  context: Ctx<G>,
  api: NetworkApi,
  id: string,
  until: "available" | "gone",
): Promise<Live | null> {
  const type = kind.type(context.globalArgs);
  let state = "unknown";
  for (let i = 0; i < MAX_POLLS; i++) {
    try {
      const { item } = await api.get(type, id);
      state = item.lifecycleState;
      if (until === "available" && state === "AVAILABLE") return item;
      if (until === "gone" && state === "TERMINATED") return null;
      if (until === "available" && gone(item)) {
        throw new Error(`${kind.label} ${id} is ${state}`);
      }
    } catch (e) {
      // A new resource can be missing for a moment; a deleted one stays so.
      if (statusOf(e) !== 404) throw e;
      if (until === "gone") return null;
    }
    await abortableSleep(api.pollMs ?? 1500, context.signal);
  }
  throw new Error(
    `${kind.label} ${id} is still ${state}; run sync to look again`,
  );
}

function sameTags(
  a: Record<string, string>,
  b: Record<string, string> = {},
): boolean {
  const flat = (t: Record<string, string>) =>
    JSON.stringify(Object.entries(t).sort(([x], [y]) => x < y ? -1 : 1));
  return flat(a) === flat(b);
}

async function driftOf<G extends CommonGlobals>(
  kind: Kind<G>,
  g: G,
  live: Live,
  api: NetworkApi,
): Promise<string[]> {
  const drift = [...await kind.drift(g, live, api)];
  if (g.displayName !== undefined && g.displayName !== live.displayName) {
    drift.push("displayName");
  }
  if (g.freeformTags && !sameTags(g.freeformTags, live.freeformTags)) {
    drift.push("freeformTags");
  }
  return drift;
}

async function record<G extends CommonGlobals>(
  kind: Kind<G>,
  context: Ctx<G>,
  api: NetworkApi,
  live: Live | null,
  absent: "not_found" | "deleted" = "not_found",
  lastId?: string,
) {
  const g = context.globalArgs;
  const name = nameOf(g);
  const id = live?.id ?? lastId ??
    (await storedFor(kind, context, api))?.id as string | undefined;
  const state = await doing(
    `Reading ${kind.label} ${name}`,
    async () =>
      withoutNulls({
        ...(live ? withoutNulls(await kind.state(live, api)) : {}),
        id,
        name,
        resourceType: kind.type(g),
        displayName: live?.displayName,
        compartmentId: g.compartmentId,
        vcnId: g.vcnId,
        region: api.region,
        status: live ? "present" : absent,
        lifecycleState: live?.lifecycleState,
        timeCreated: iso(live?.timeCreated),
        freeformTags: live?.freeformTags,
        drift: live ? await driftOf(kind, g, live, api) : [],
        syncedAt: new Date().toISOString(),
      }),
  );
  context.logger?.info("Recorded {label} {name}: {status}, drift: {drift}", {
    label: kind.label,
    name,
    status: state.status,
    drift: state.drift.join(", ") || "none",
  });
  return {
    dataHandles: [await context.writeResource(kind.spec, kind.spec, state)],
  };
}

/** Create the resource, or adopt the existing one unchanged. */
export function create<G extends CommonGlobals>(
  kind: Kind<G>,
  args: Injected,
  context: Ctx<G>,
) {
  return withApi(args, context, async (api) => {
    const g = context.globalArgs;
    const name = nameOf(g);
    const existing = await find(kind, context, api);
    if (existing) {
      context.logger?.warning(
        "{label} {name} already exists; adopted it unchanged",
        { label: kind.label, name },
      );
      return await record(kind, context, api, existing.item);
    }
    context.logger?.info("Creating {label} {name}", {
      label: kind.label,
      name,
    });
    const live = await doing(`Creating ${kind.label} ${name}`, async () => {
      const made = await api.create(
        kind.type(g),
        withoutNulls({
          compartmentId: g.compartmentId,
          vcnId: g.vcnId,
          displayName: name,
          freeformTags: g.freeformTags,
          ...await kind.createDetails(g, api),
        }),
      );
      const ready = (await settle(kind, context, api, made.id, "available"))!;
      await kind.applyExtra?.(g, ready, kind.extra ?? [], api);
      return ready;
    });
    return await record(kind, context, api, live);
  });
}

/** Apply the settings that differ. */
export function update<G extends CommonGlobals>(
  kind: Kind<G>,
  args: Injected,
  context: Ctx<G>,
) {
  return withApi(args, context, async (api) => {
    const g = context.globalArgs;
    const name = nameOf(g);
    const found = await find(kind, context, api);
    if (!found) {
      throw new Error(
        `There is no ${kind.label} named ${name} (run create first).`,
      );
    }
    const drift = await driftOf(kind, g, found.item, api);
    const fixed = drift.filter((d) => kind.fixed?.includes(d));
    if (fixed.length) {
      throw new Error(
        `Nothing changed: ${
          fixed.join(", ")
        } of ${kind.label} ${name} cannot be changed after creation. Correct the definition, or delete the ${kind.label} and create it again.`,
      );
    }
    if (!drift.length) return await record(kind, context, api, found.item);
    context.logger?.info("Updating {drift} of {label} {name}", {
      drift: drift.join(", "),
      label: kind.label,
      name,
    });
    const live = await doing(`Updating ${kind.label} ${name}`, async () => {
      if (drift.some((d) => !kind.extra?.includes(d))) {
        await api.update(
          kind.type(g),
          found.item.id,
          withoutNulls({
            ...await kind.updateDetails(g, drift, api),
            displayName: drift.includes("displayName")
              ? g.displayName
              : undefined,
            freeformTags: drift.includes("freeformTags")
              ? g.freeformTags
              : undefined,
          }),
          found.etag,
        );
      }
      await kind.applyExtra?.(g, found.item, drift, api);
      return await settle(kind, context, api, found.item.id, "available");
    });
    return await record(kind, context, api, live);
  });
}

/** Delete the resource; OCI refuses while something still uses it. */
export function remove<G extends CommonGlobals>(
  kind: Kind<G>,
  args: z.infer<typeof DeleteArgs> & Injected,
  context: Ctx<G>,
) {
  return withApi(args, context, async (api) => {
    const g = context.globalArgs;
    const name = nameOf(g);
    if (g.useVcnDefault) {
      throw new Error(
        `Not deleted: a VCN's default ${kind.label} goes only with the VCN.`,
      );
    }
    if (args.confirm !== name) {
      throw new Error(`Not deleted: confirm must be exactly "${name}".`);
    }
    const found = await find(kind, context, api);
    if (found) {
      context.logger?.info("Deleting {label} {name}", {
        label: kind.label,
        name,
      });
      await doing(`Deleting ${kind.label} ${name}`, async () => {
        await api.delete(kind.type(g), found.item.id, found.etag);
        await settle(kind, context, api, found.item.id, "gone");
      });
    }
    return await record(kind, context, api, null, "deleted", found?.item.id);
  });
}

/** Refresh the stored state and drift. */
export function sync<G extends CommonGlobals>(
  kind: Kind<G>,
  args: Injected,
  context: Ctx<G>,
) {
  return withApi(
    args,
    context,
    async (api) =>
      await record(
        kind,
        context,
        api,
        (await find(kind, context, api))?.item ?? null,
      ),
  );
}

/** Pre-flight check: the arguments are coherent. Makes no calls. */
export const argumentsCheck = {
  description:
    "The credential arguments are all four key arguments or none, and the resource is named",
  labels: ["policy"],
  execute: (context: { globalArgs: CommonGlobals }) => {
    const g = context.globalArgs;
    const errors: string[] = [];
    const set = [g.tenancyId, g.userId, g.fingerprint, g.privateKey]
      .filter((v) => v !== undefined).length;
    if (set > 0 && set < 4) {
      errors.push(
        "Set all of tenancyId, userId, fingerprint and privateKey, or none of them.",
      );
    }
    if (set > 0 && (g.configFile !== undefined || g.profile !== undefined)) {
      errors.push("Key arguments and configFile/profile cannot be combined.");
    }
    if (set > 0 && !g.region) {
      errors.push("Set region when authenticating with key arguments.");
    }
    if (!g.displayName && !g.useVcnDefault) {
      errors.push("Set displayName (or useVcnDefault).");
    }
    return Promise.resolve(
      errors.length ? { pass: false, errors } : { pass: true },
    );
  },
};
