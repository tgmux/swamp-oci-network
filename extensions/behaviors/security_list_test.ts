/**
 * Tests of the security list behavior against the in-memory fake.
 *
 * @module
 */
import { assertEquals } from "jsr:@std/assert@1.0.19";
import { behavior as securityList } from "./security_list.ts";
import { run } from "./_lib/fake_api_test_util.ts";
import { withVcn } from "./_lib/fixtures_test_util.ts";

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
