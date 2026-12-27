/**
 * OCI authentication, retry rules and error helpers, as in
 * `@dodgy-cloud/oci-identity`.
 *
 * @module
 */
import process from "node:process";
import * as common from "npm:oci-common@2.149.0";

/** How a behavior authenticates. */
export const AUTH_TYPES = [
  "api_key",
  "security_token",
  "instance_principal",
  "resource_principal",
] as const;
export type AuthType = typeof AUTH_TYPES[number];

/** The credential arguments every behavior takes. */
export interface AuthArgs {
  auth?: AuthType;
  tenancyId?: string;
  userId?: string;
  fingerprint?: string;
  privateKey?: string;
  passphrase?: string;
  configFile?: string;
  profile?: string;
  region?: string;
}

/** Attempts per call, the first included, for throttling and server errors. */
const RETRY_ATTEMPTS = 6;

/** Longest wait between attempts, in seconds. */
const MAX_RETRY_DELAY = 8;

/**
 * The SDK's retry rules (429, 5xx, network errors) with a short backoff that
 * gives up at once when `signal` aborts.
 */
export function retryConfiguration(
  signal: AbortSignal,
): common.RetryConfiguration {
  const defaults = common.OciSdkDefaultRetryConfiguration;
  return {
    retryCondition: (e) => !signal.aborted && defaults.retryCondition(e),
    terminationStrategy: {
      shouldTerminate: (c) =>
        signal.aborted || c.attemptCount >= RETRY_ATTEMPTS - 1,
    },
    delayStrategy: {
      delay: (c) =>
        Math.min(2 ** c.attemptCount, MAX_RETRY_DELAY) + Math.random(),
    },
  };
}

/**
 * Retry rules for a call that must not run twice: only a 429 is retried,
 * because a throttled request was refused before OCI acted on it. After a
 * 5xx or a lost connection the call may have taken effect, and repeating it
 * would fail as a duplicate or against its own ETag.
 *
 * The SDK asks `retryCondition` only about service errors; a network error
 * goes straight to `shouldTerminate`, which therefore stops unless the last
 * error was a 429.
 */
export function throttleRetryConfiguration(
  signal: AbortSignal,
): common.RetryConfiguration {
  let throttled = false;
  return {
    ...retryConfiguration(signal),
    retryCondition: (e) => {
      throttled = !signal.aborted && e.statusCode === 429;
      return throttled;
    },
    terminationStrategy: {
      shouldTerminate: (c) => {
        const stop = signal.aborted || !throttled ||
          c.attemptCount >= RETRY_ATTEMPTS - 1;
        throttled = false;
        return stop;
      },
    },
  };
}

const KEY_ARGS = [
  "tenancyId",
  "userId",
  "fingerprint",
  "privateKey",
  "passphrase",
] as const;

/** An authentication provider and the region it implies, if any. */
export interface Credentials {
  provider: common.AuthenticationDetailsProvider;
  region: string | null;
  tenancyId: string;
}

/** The region a provider carries, or null. */
function providerRegion(
  provider: { getRegion?: () => unknown },
): string | null {
  try {
    const region = provider.getRegion?.() as { regionId?: string } | undefined;
    return region?.regionId ?? null;
  } catch {
    return null;
  }
}

/** The tenancy a provider signs for. */
function tenancyOf(provider: unknown): string {
  const id = (provider as { getTenantId?: () => string }).getTenantId?.();
  if (!id) throw new Error("The OCI credentials name no tenancy.");
  return id;
}

/**
 * Build the credentials the arguments ask for.
 *
 * - Key arguments (tenancyId, userId, fingerprint, privateKey) → that API
 *   key. A key argument that is set but blank (a vault value that resolved
 *   to "") is an error, never a silent fallback to the host's config file.
 * - `auth: security_token` → the session of a config file profile
 *   (`oci session authenticate`).
 * - `auth: instance_principal` / `resource_principal` → the principal of
 *   the OCI instance or function running swamp.
 * - Otherwise → the API key of a config file profile.
 */
export async function credentialsFrom(g: AuthArgs): Promise<Credentials> {
  const explicit = KEY_ARGS.some((k) => g[k] !== undefined);
  const fromEnv = process.env.OCI_CLI_AUTH;
  // Explicit key arguments are an API key; OCI_CLI_AUTH only picks among
  // the ambient sources.
  const auth: AuthType = g.auth ??
    (!explicit && (AUTH_TYPES as readonly string[]).includes(fromEnv ?? "")
      ? fromEnv as AuthType
      : "api_key");
  if (explicit) {
    if (auth !== "api_key") {
      throw new Error(
        `Key arguments (tenancyId, userId, fingerprint, privateKey) are API key authentication; they cannot be used with auth "${auth}".`,
      );
    }
    if (g.configFile !== undefined || g.profile !== undefined) {
      throw new Error(
        "Set either the key arguments (tenancyId, userId, fingerprint, privateKey) or configFile/profile, not both.",
      );
    }
    const { tenancyId, userId, fingerprint, privateKey, passphrase } = g;
    if (
      !tenancyId?.trim() || !userId?.trim() || !fingerprint?.trim() ||
      !privateKey?.trim() || (passphrase !== undefined && !passphrase.trim())
    ) {
      throw new Error(
        "Key arguments are incomplete: set tenancyId, userId, fingerprint and privateKey to non-empty values (passphrase optional, but not empty), or set none of them to use the OCI config file.",
      );
    }
    // A key pasted into a single-line secret often arrives with literal \n.
    const pem = privateKey.includes("\n")
      ? privateKey
      : privateKey.replaceAll("\\n", "\n");
    return {
      provider: new common.SimpleAuthenticationDetailsProvider(
        tenancyId.trim(),
        userId.trim(),
        fingerprint.trim(),
        pem,
        passphrase ?? null,
      ),
      region: null,
      tenancyId: tenancyId.trim(),
    };
  }
  switch (auth) {
    case "instance_principal": {
      let provider: common.AuthenticationDetailsProvider & {
        getRegion(): common.Region;
      };
      try {
        provider = await new common
          .InstancePrincipalsAuthenticationDetailsProviderBuilder().build();
      } catch (e) {
        throw new Error(
          `Instance principal authentication failed (it works only on an OCI compute instance in a dynamic group): ${
            errorText(e)
          }`,
        );
      }
      return {
        provider,
        region: providerRegion(provider),
        tenancyId: tenancyOf(provider),
      };
    }
    case "resource_principal": {
      let provider: common.ResourcePrincipalAuthenticationDetailsProvider;
      try {
        provider = common.ResourcePrincipalAuthenticationDetailsProvider
          .builder();
      } catch (e) {
        throw new Error(
          `Resource principal authentication failed (it works only inside OCI services such as Functions): ${
            errorText(e)
          }`,
        );
      }
      return {
        provider,
        region: providerRegion(provider),
        tenancyId: tenancyOf(provider),
      };
    }
    case "security_token":
    case "api_key": {
      const build = () =>
        auth === "security_token"
          ? new common.SessionAuthDetailProvider(g.configFile, g.profile)
          : new common.ConfigFileAuthenticationDetailsProvider(
            g.configFile,
            g.profile,
          );
      let provider: common.AuthenticationDetailsProvider;
      try {
        provider = withLentRegion(g.region, build);
      } catch (e) {
        throw new Error(
          `Could not read the OCI config file ${
            g.configFile ?? "~/.oci/config"
          } (profile ${g.profile ?? "DEFAULT"}, auth ${auth}): ${errorText(e)}`,
        );
      }
      return {
        provider,
        region: providerRegion(
          provider as unknown as { getRegion?: () => unknown },
        ),
        tenancyId: tenancyOf(provider),
      };
    }
  }
}

/**
 * The SDK refuses a config profile without a region unless OCI_REGION is
 * set, so the `region` argument is lent to it for the construction, which
 * is synchronous: nothing else can see the variable meanwhile.
 */
function withLentRegion<T>(region: string | undefined, build: () => T): T {
  const r = region?.trim().toLowerCase();
  if (!r || process.env.OCI_REGION !== undefined) return build();
  process.env.OCI_REGION = r;
  try {
    return build();
  } finally {
    delete process.env.OCI_REGION;
  }
}

/**
 * Start `start` unless `signal` has aborted, and settle with it or reject as
 * soon as `signal` aborts, whichever comes first.
 */
export function abortable<T>(
  start: () => Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  const p = start();
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}

/**
 * `o` without its null fields. OCI sends `null` for unset fields, which the
 * stored schemas (optional, not nullable) would refuse.
 */
export function withoutNulls<T extends object>(o: T): T {
  return Object.fromEntries(
    Object.entries(o).filter(([, v]) => v !== null && v !== undefined),
  ) as T;
}

/** An SDK date (typed Date, an ISO string on the wire) as an ISO string. */
export function iso(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (value instanceof Date) return value.toISOString();
  const d = new Date(String(value));
  return Number.isNaN(d.getTime()) ? String(value) : d.toISOString();
}

/** An OCI error as `<status> <code>: <message>`, or the plain message. */
export function errorText(e: unknown): string {
  if (e && typeof e === "object") {
    const err = e as {
      statusCode?: number;
      serviceCode?: string;
      message?: string;
      opcRequestId?: string;
    };
    if (err.serviceCode) {
      const id = err.opcRequestId
        ? ` (opc-request-id ${err.opcRequestId})`
        : "";
      return `${err.statusCode ?? ""} ${err.serviceCode}: ${
        err.message ?? ""
      }${id}`.trim();
    }
    if (err.message) return err.message;
  }
  return String(e);
}

/** The HTTP status of an SDK error, if any. */
export function statusOf(e: unknown): number | undefined {
  return e && typeof e === "object"
    ? (e as { statusCode?: number }).statusCode
    : undefined;
}

export function abortableSleep(
  ms: number,
  signal?: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(signal!.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
