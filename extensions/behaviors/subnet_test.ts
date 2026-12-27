/**
 * Tests of the subnet behavior against the in-memory fake.
 *
 * @module
 */
import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import { behavior as subnet } from "./subnet.ts";
import { run } from "./_lib/fake_api_test_util.ts";
import { withVcn } from "./_lib/fixtures_test_util.ts";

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
