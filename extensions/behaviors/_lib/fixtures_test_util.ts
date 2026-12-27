/**
 * A VCN the tests build on.
 *
 * @module
 */
import { behavior as vcn } from "../vcn.ts";
import { FakeApi, run } from "./fake_api_test_util.ts";

export const V = { displayName: "main", cidrBlocks: ["10.20.0.0/16"] };

export async function withVcn() {
  const api = new FakeApi();
  const { state } = await run(vcn, api, "create", V);
  return { api, vcnId: state.id as string, state };
}
