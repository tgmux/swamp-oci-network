/**
 * Tests of the route table behavior against the in-memory fake.
 *
 * @module
 */
import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import { behavior as routeTable } from "./route_table.ts";
import { run } from "./_lib/fake_api_test_util.ts";
import { withVcn } from "./_lib/fixtures_test_util.ts";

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
