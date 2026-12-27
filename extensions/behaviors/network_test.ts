/**
 * Tests of the networking behaviors against the in-memory fake.
 *
 * @module
 */
import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import { behavior as gateway } from "./gateway.ts";
import { behavior as nsg } from "./nsg.ts";
import { behavior as routeTable } from "./route_table.ts";
import { behavior as securityList } from "./security_list.ts";
import { behavior as subnet } from "./subnet.ts";
import { behavior as vcn } from "./vcn.ts";
import {
  FakeApi,
  FakeOciError,
  run,
  type Store,
} from "./_lib/fake_api_test_util.ts";

const V = { displayName: "main", cidrBlocks: ["10.20.0.0/16"] };
async function withVcn() {
  const api = new FakeApi();
  const { state } = await run(vcn, api, "create", V);
  return { api, vcnId: state.id as string, state };
}

Deno.test("create waits until available, records it and closes the client", async () => {
  const { api, state } = await withVcn();
  assertEquals(state.status, "present");
  assertEquals(state.lifecycleState, "AVAILABLE");
  assertEquals(state.drift, []);
  assert(state.defaultSecurityListId);
  assertEquals(api.closed, 1);
});

Deno.test("create adopts one of the same name and changes nothing", async () => {
  const { api, vcnId } = await withVcn();
  const r = await run(vcn, api, "create", { ...V, freeformTags: { a: "b" } });
  assertEquals(r.state.id, vcnId);
  assertEquals(r.state.drift, ["freeformTags"]);
  assertEquals(api.ops("create").length, 1);
  assertEquals(api.ops("update").length, 0);
});

Deno.test("a name two resources share is refused", async () => {
  const { api } = await withVcn();
  await api.create("Vcn", {
    ...V,
    compartmentId: "ocid1.compartment.oc1..test",
  });
  await assertRejects(
    () => run(vcn, api, "sync", V),
    Error,
    "2 resources have that name",
  );
});

Deno.test("a recorded VCN renamed elsewhere is still found, and update names it back", async () => {
  const api = new FakeApi();
  const store: Store = new Map();
  const { state } = await run(vcn, api, "create", V, {}, store);
  api.items.get(state.id)!.displayName = "other";
  const seen = await run(vcn, api, "sync", V, {}, store);
  assertEquals(seen.state.drift, ["displayName"]);
  const fixed = await run(vcn, api, "update", V, {}, store);
  assertEquals(fixed.state.displayName, "main");
  assertEquals(fixed.state.drift, []);
});

Deno.test("a stored id is not used once the definition names another resource", async () => {
  const api = new FakeApi();
  const store: Store = new Map();
  const first = await run(vcn, api, "create", V, {}, store);
  const second = await run(
    vcn,
    api,
    "create",
    { ...V, displayName: "b" },
    {},
    store,
  );
  assert(first.state.id !== second.state.id);
});

Deno.test("update refuses what OCI fixes at creation, and changes nothing", async () => {
  const { api } = await withVcn();
  await assertRejects(
    () =>
      run(vcn, api, "update", {
        ...V,
        cidrBlocks: ["10.0.0.0/16"],
        freeformTags: { a: "b" },
      }),
    Error,
    "Nothing changed: cidrBlocks",
  );
  assertEquals(api.ops("update").length, 0);
});

Deno.test("delete needs the name, reports what is in use, and waits until gone", async () => {
  const { api, vcnId } = await withVcn();
  const S = { vcnId, displayName: "app", cidrBlock: "10.20.1.0/24" };
  await run(subnet, api, "create", S);
  await assertRejects(
    () => run(vcn, api, "delete", V, { confirm: "x" }),
    Error,
    "Not deleted",
  );
  await assertRejects(
    () => run(vcn, api, "delete", V, { confirm: "main" }),
    Error,
    "409 Conflict",
  );
  await run(subnet, api, "delete", S, { confirm: "app" });
  const r = await run(vcn, api, "delete", V, { confirm: "main" });
  assertEquals([r.state.status, r.state.id], ["deleted", vcnId]);
  const again = await run(vcn, api, "delete", V, { confirm: "main" });
  assertEquals(again.state.status, "deleted");
});

Deno.test("sync records not_found, but an unreadable compartment is an error", async () => {
  const api = new FakeApi();
  assertEquals((await run(vcn, api, "sync", V)).state.status, "not_found");
  api.failNext.set("list", new FakeOciError(404, "NotAuthorizedOrNotFound"));
  await assertRejects(
    () => run(vcn, api, "sync", V),
    Error,
    "NotAuthorizedOrNotFound",
  );
  assertEquals(api.closed, 2);
});

Deno.test("a subnet is private unless it says public", async () => {
  const { api, vcnId } = await withVcn();
  const S = { vcnId, displayName: "app", cidrBlock: "10.20.1.0/24" };
  const { state } = await run(subnet, api, "create", S);
  assertEquals(state.public, false);
  assertEquals(
    (api.ops("create").at(-1)!.args[1] as Record<string, unknown>)
      .prohibitPublicIpOnVnic,
    true,
  );
  await assertRejects(
    () => run(subnet, api, "update", { ...S, public: true }),
    Error,
    "public of subnet app cannot be changed",
  );
  const moved = await run(subnet, api, "update", { ...S, routeTableId: "rt" });
  assertEquals(moved.state.routeTableId, "rt");
  assertEquals(api.ops("update").at(-1)!.args[2], { routeTableId: "rt" });
});

Deno.test("gateways: each kind is created, switched and described its own way", async () => {
  const { api, vcnId } = await withVcn();
  const g = (kind: string, more = {}) => ({
    vcnId,
    kind,
    displayName: kind,
    ...more,
  });
  await run(gateway, api, "create", g("internet"));
  const off = await run(
    gateway,
    api,
    "update",
    g("internet", { enabled: false }),
  );
  assertEquals([off.state.enabled, off.state.drift], [false, []]);
  await run(gateway, api, "create", g("nat"));
  await run(gateway, api, "update", g("nat", { enabled: false }));
  assertEquals(api.ops("update").at(-1)!.args[2], { blockTraffic: true });
  const svc = await run(gateway, api, "create", g("service"));
  assertEquals(
    svc.state.serviceCidr,
    "all-ord-services-in-oracle-services-network",
  );
  const less = await run(
    gateway,
    api,
    "update",
    g("service", { services: "object-storage" }),
  );
  assertEquals(less.state.serviceCidr, "oci-ord-objectstorage");
});

Deno.test("the default route table takes routes, ignores LOCAL ones and stays", async () => {
  const { api, vcnId, state } = await withVcn();
  const g = {
    vcnId,
    useVcnDefault: true,
    routes: [
      { destination: "0.0.0.0/0", gatewayId: "igw" },
      { destination: "all-ord-services", gatewayId: "sgw" },
    ],
  };
  const adopted = await run(routeTable, api, "create", g);
  assertEquals(adopted.state.id, state.defaultRouteTableId);
  assertEquals(adopted.state.drift, ["routes"]);
  await run(routeTable, api, "update", g);
  const live = api.items.get(state.defaultRouteTableId)!;
  assertEquals(
    live.routeRules.map((r: { destinationType: string }) => r.destinationType),
    ["CIDR_BLOCK", "SERVICE_CIDR_BLOCK"],
  );
  live.routeRules.push({
    destination: "10.20.0.0/16",
    networkEntityId: "x",
    routeType: "LOCAL",
  });
  assertEquals((await run(routeTable, api, "sync", g)).state.drift, []);
  await assertRejects(
    () => run(routeTable, api, "delete", g, { confirm: "default" }),
    Error,
    "goes only with the VCN",
  );
});

Deno.test("the default security list's open SSH is shown, then replaced", async () => {
  const { api, vcnId } = await withVcn();
  const g = {
    vcnId,
    useVcnDefault: true,
    ingress: [],
    egress: [{ destination: "0.0.0.0/0", protocol: "all" }],
  };
  const { state } = await run(securityList, api, "create", g);
  assertEquals(state.ingress, [
    { source: "0.0.0.0/0", protocol: "tcp", ports: "22" },
  ]);
  assertEquals(state.drift, ["ingress"]);
  const fixed = await run(securityList, api, "update", g);
  assertEquals([fixed.state.ingress, fixed.state.drift], [[], []]);
  assertEquals(api.ops("update")[0].args[2], { ingressSecurityRules: [] });
});

Deno.test("an NSG gains new rules before it loses old ones, and keeps the rest", async () => {
  const { api, vcnId } = await withVcn();
  const https = {
    source: "0.0.0.0/0",
    protocol: "tcp",
    ports: "443",
    description: "web",
  };
  const ping = { source: "10.20.0.0/16", protocol: "icmp", icmpType: 8 };
  const g = { vcnId, displayName: "web", ingress: [https, ping], egress: [] };
  const { state } = await run(nsg, api, "create", g);
  assertEquals(state.drift, []);
  const kept = api.rules.get(state.id)![0].id;
  const from = api.calls.length;
  const changed = await run(nsg, api, "update", {
    ...g,
    ingress: [{ ...https, description: "site" }],
    egress: [{ destination: state.id, protocol: "udp", ports: "53-54" }],
  });
  assertEquals(changed.state.drift, []);
  assertEquals(
    api.calls.slice(from).map((c) => c.op).filter((o) => /Nsg|update/.test(o))
      .filter((o) => o !== "listNsgRules"),
    ["addNsgRules", "updateNsgRules", "removeNsgRules"],
  );
  const rules = api.rules.get(state.id)!;
  assertEquals(rules.map((r) => r.description ?? ""), ["site", ""]);
  assertEquals(rules[0].id, kept);
  assertEquals(rules[1].destinationType, "NETWORK_SECURITY_GROUP");
  const calls = api.calls.length;
  await run(
    nsg,
    api,
    "update",
    changed.state && {
      ...g,
      ingress: [{ ...https, description: "site" }],
      egress: [{ destination: state.id, protocol: "udp", ports: "53-54" }],
    },
  );
  assert(
    !api.calls.slice(calls).some((c) => /^(add|update|remove)/.test(c.op)),
  );
});

Deno.test("rules that make no sense are refused before anything is created", async () => {
  const { api, vcnId } = await withVcn();
  const cases: [Record<string, unknown>, string][] = [
    [{ protocol: "all", ports: "22" }, "ports go with"],
    [{ protocol: "tcp", ports: "90-80" }, "ascending range"],
    [{ protocol: "tcp", icmpType: 8 }, "icmpType goes with"],
    [{ protocol: "icmp", icmpCode: 0 }, "icmpCode needs"],
  ];
  for (const behavior of [securityList, nsg]) {
    const before = api.items.size;
    for (const [rule, message] of cases) {
      await assertRejects(
        () =>
          run(behavior, api, "create", {
            vcnId,
            displayName: "bad",
            ingress: [{ source: "10.0.0.0/8", ...rule }],
            egress: [],
          }),
        Error,
        message,
      );
    }
    assertEquals(api.items.size, before);
  }
});
