/**
 * Tests of the NSG behavior against the in-memory fake.
 *
 * @module
 */
import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import { behavior as nsg } from "./nsg.ts";
import { behavior as securityList } from "./security_list.ts";
import { run } from "./_lib/fake_api_test_util.ts";
import { withVcn } from "./_lib/fixtures_test_util.ts";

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
