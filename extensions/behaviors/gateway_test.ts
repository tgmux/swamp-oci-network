/**
 * Tests of the gateway behavior against the in-memory fake.
 *
 * @module
 */
import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import { behavior as gateway } from "./gateway.ts";
import { COMPARTMENT, run } from "./_lib/fake_api_test_util.ts";
import { withVcn } from "./_lib/fixtures_test_util.ts";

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

Deno.test("a gateway a route still uses is not deleted", async () => {
  const { api, vcnId } = await withVcn();
  const g = { vcnId, kind: "nat", displayName: "nat" };
  const { state } = await run(gateway, api, "create", g);
  const table = await api.create("RouteTable", {
    vcnId,
    compartmentId: COMPARTMENT,
    displayName: "rt",
    routeRules: [{ destination: "0.0.0.0/0", networkEntityId: state.id }],
  });
  await assertRejects(
    () => run(gateway, api, "delete", g, { confirm: "nat" }),
    Error,
    "409 Conflict",
  );
  await api.delete("RouteTable", table.id);
  await api.get("RouteTable", table.id);
  const r = await run(gateway, api, "delete", g, { confirm: "nat" });
  assertEquals(r.state.status, "deleted");
});
