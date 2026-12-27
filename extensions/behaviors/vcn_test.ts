/**
 * Tests of the VCN behavior against the in-memory fake.
 *
 * @module
 */
import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import { behavior as subnet } from "./subnet.ts";
import { behavior as vcn } from "./vcn.ts";
import {
  FakeApi,
  FakeOciError,
  run,
  type Store,
} from "./_lib/fake_api_test_util.ts";
import { V, withVcn } from "./_lib/fixtures_test_util.ts";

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
