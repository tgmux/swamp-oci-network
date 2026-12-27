/**
 * Tests of the real SDK wiring in _lib/network.ts, with `fetch` stubbed out:
 * no network calls are made.
 *
 * @module
 */
import {
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.19";
import { generateKeyPairSync } from "node:crypto";
import {
  type NetworkApi,
  type ResourceName,
  RESOURCES,
  sdkApi,
} from "./_lib/network.ts";
import { credentialsFrom, errorText } from "./_lib/oci.ts";

const pem = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey
  .export({ type: "pkcs8", format: "pem" }) as string;

interface Seen {
  method: string;
  url: URL;
  headers: Headers;
  body: string;
}

async function withApi(
  respond: (call: number) => Response,
  fn: (api: NetworkApi, seen: Seen[]) => Promise<void>,
) {
  const credentials = await credentialsFrom({
    tenancyId: "ocid1.tenancy.oc1..t",
    userId: "ocid1.user.oc1..u",
    fingerprint: "00:11:22:33:44:55:66:77:88:99:aa:bb:cc:dd:ee:ff",
    privateKey: pem,
  });
  const original = globalThis.fetch;
  const seen: Seen[] = [];
  globalThis.fetch =
    (async (input: Request | URL | string, init?: RequestInit) => {
      const r = new Request(input, init);
      seen.push({
        method: r.method,
        url: new URL(r.url),
        headers: r.headers,
        body: await r.text(),
      });
      return respond(seen.length);
    }) as typeof fetch;
  const api = sdkApi(
    credentials,
    "us-chicago-1",
    new AbortController().signal,
  );
  try {
    await fn(api, seen);
  } finally {
    api.close?.();
    globalThis.fetch = original;
  }
}
const json = (status: number, body: unknown, headers = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
const opts = { sanitizeOps: false, sanitizeResources: false };

Deno.test({
  name: "every type's calls exist in the SDK and take these parameters",
  ...opts,
  fn: async () => {
    for (const type of Object.keys(RESOURCES) as ResourceName[]) {
      await withApi(
        () => json(200, { id: "x", displayName: "n" }, { etag: "e1" }),
        async (api, seen) => {
          const got = await api.get(type, "the-id");
          assertEquals(got.item.id, "x");
          // An internet gateway's ETag changes on every read, so it is dropped.
          assertEquals(
            got.etag,
            type === "InternetGateway" ? undefined : "e1",
          );
          assertEquals((await api.create(type, { displayName: "n" })).id, "x");
          await api.update(type, "the-id", { displayName: "m" }, "e1");
          await api.delete(type, "the-id", "e1");
          assertEquals(seen.map((s) => s.method), [
            "GET",
            "POST",
            "PUT",
            "DELETE",
          ]);
          assertEquals(seen[0].url.host, "iaas.us-chicago-1.oraclecloud.com");
          for (const i of [0, 2, 3]) {
            assertStringIncludes(seen[i].url.pathname, "/the-id");
          }
          assertEquals(JSON.parse(seen[1].body), { displayName: "n" });
          assertEquals(JSON.parse(seen[2].body), { displayName: "m" });
          assertEquals(seen[2].headers.get("if-match"), "e1");
          assertEquals(seen[3].headers.get("if-match"), "e1");
        },
      );
    }
  },
});

Deno.test({
  name: "listings are limited to the VCN and follow pages",
  ...opts,
  fn: async () => {
    for (const type of Object.keys(RESOURCES) as ResourceName[]) {
      await withApi(
        (n) =>
          n === 1
            ? json(200, [{ id: "1" }], { "opc-next-page": "p2" })
            : json(200, [{ id: "2" }]),
        async (api, seen) => {
          const vcnId = type === "Vcn" ? undefined : "v";
          const items = await api.list(type, "c", vcnId);
          assertEquals(items.map((i) => i.id), ["1", "2"]);
          assertEquals(seen[0].url.searchParams.get("compartmentId"), "c");
          assertEquals(
            seen[0].url.searchParams.get("vcnId"),
            vcnId ?? null,
          );
          assertEquals(seen[1].url.searchParams.get("page"), "p2");
        },
      );
    }
  },
});

Deno.test({
  name: "a change is not repeated after a server error",
  ...opts,
  fn: async () => {
    await withApi(
      () => json(500, { code: "InternalError", message: "x" }),
      async (api, seen) => {
        const e = await assertRejects(() =>
          api.create("Vcn", { compartmentId: "c" })
        );
        assertStringIncludes(errorText(e), "500 InternalError");
        assertEquals(seen.length, 1);
      },
    );
  },
});

Deno.test({
  name: "security rules survive the SDK's serialization, in batches of 25",
  ...opts,
  fn: async () => {
    await withApi(() => json(200, {}), async (api, seen) => {
      const rule = {
        direction: "INGRESS",
        source: "10.0.0.0/8",
        sourceType: "CIDR_BLOCK",
        protocol: "6",
        isStateless: false,
        tcpOptions: { destinationPortRange: { min: 22, max: 22 } },
      };
      await api.addNsgRules("n", Array(26).fill(rule));
      assertEquals(
        seen.map((s) => JSON.parse(s.body).securityRules.length),
        [25, 1],
      );
      assertEquals(JSON.parse(seen[1].body).securityRules[0], rule);
      await api.update("SecurityList", "s", { ingressSecurityRules: [] });
      assertEquals(JSON.parse(seen[2].body), { ingressSecurityRules: [] });
    });
  },
});
