import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  ProviderInstanceEnvironmentVariable,
  ProviderInstanceId,
  sortProviderInstances,
} from "./providerInstance.ts";

const decodeEnvironmentVariable = Schema.decodeUnknownSync(ProviderInstanceEnvironmentVariable);

describe("ProviderInstanceEnvironmentVariable", () => {
  it("treats a stored reference as sensitive even when the flag is missing or false", () => {
    const secret = { provider: "onepassword", reference: "op://Private/item/field" };
    expect(decodeEnvironmentVariable({ name: "API_KEY", secret })).toMatchObject({
      value: secret,
      sensitive: true,
    });
    expect(decodeEnvironmentVariable({ name: "API_KEY", sensitive: false, secret }).sensitive).toBe(
      true,
    );
  });
});

it("places listed providers first and keeps the relative order of unlisted providers", () => {
  const instances = ["codex", "claude", "work", "pi"].map((id) => ({
    instanceId: ProviderInstanceId.make(id),
  }));
  expect(sortProviderInstances(instances, [])).toBe(instances);
  const order = ["pi", "removed", "work", "pi"].map((id) => ProviderInstanceId.make(id));
  expect(sortProviderInstances(instances, order)).toEqual([
    instances[3],
    instances[2],
    instances[0],
    instances[1],
  ]);
});
