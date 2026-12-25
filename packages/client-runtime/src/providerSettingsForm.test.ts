import { describe, expect, it } from "vite-plus/test";
import { TrimmedString } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { makeProviderSettingsSchema } from "@t3tools/contracts/settings";
import { SettingsSecretValue } from "@t3tools/contracts/settingsSecretValue";
import * as Schema from "effect/Schema";
import { sourceControlClients } from "./sourceControlClients.ts";
import { providerClients } from "./providerClients.ts";
import {
  deriveProviderSettingsFields,
  localizeProviderEnvironmentField,
  nextProviderConfigWithFieldValue,
  reconcileRowsDraft,
  seedRowsDraft,
  toCommandArgumentRows,
} from "./providerSettingsForm.ts";
import { mSource, type M } from "gt-i18n";

describe("ProviderSettingsForm helpers", () => {
  it("links the Bitbucket API token description to token creation with the required scopes", () => {
    const settingsSchema = sourceControlClients.get("bitbucket").settings;
    if (settingsSchema === undefined) throw new Error("Bitbucket has no settings schema");
    const field = deriveProviderSettingsFields({ settingsSchema }).find(
      (candidate) => candidate.key === "apiToken",
    );
    const link = field?.descriptionLink;
    if (link === undefined) throw new Error("The API token description has no creation link");
    const url = new URL(link.href);

    expect(field).toMatchObject({
      control: "password",
      secret: true,
      description: "Reaches every repository your Atlassian account can.",
    });
    expect(link.label).toBe("Create an API token");
    expect(`${url.origin}${url.pathname}`).toBe(
      "https://id.atlassian.com/manage-profile/security/api-tokens",
    );
    expect(Object.fromEntries(url.searchParams)).toEqual({
      autofillToken: "",
      appId: "bitbucket",
      expiryDays: "30",
      selectedScopes: JSON.stringify([
        "read:user:bitbucket",
        "read:workspace:bitbucket",
        "read:repository:bitbucket",
        "write:repository:bitbucket",
        "admin:repository:bitbucket",
        "read:pullrequest:bitbucket",
        "write:pullrequest:bitbucket",
        "read:pipeline:bitbucket",
        "write:pipeline:bitbucket",
      ]),
    });
  });

  it("keeps every masked field as a stored secret and offers a reference only where typed so", () => {
    const settingsSchema = makeProviderSettingsSchema({
      token: TrimmedString.pipe(
        Schema.annotateKey({ providerSettingsForm: { control: "password" } }),
      ),
      apiKey: SettingsSecretValue,
    });

    expect(
      deriveProviderSettingsFields({ settingsSchema }).map(
        ({ key, secret, acceptsSecretReference }) => ({ key, secret, acceptsSecretReference }),
      ),
    ).toEqual([
      { key: "token", secret: true, acceptsSecretReference: undefined },
      { key: "apiKey", secret: true, acceptsSecretReference: true },
    ]);
  });

  it("offers both MiniMax account regions and keeps the M Plan key in the secret environment fields", () => {
    const definition = providerClients.get(ProviderDriverKind.make("minimaxCode"));
    expect(definition).toBeDefined();
    const fields = deriveProviderSettingsFields(definition!);
    expect(fields.map((field) => field.key)).toEqual(["region", "binaryPath"]);
    expect(fields[0]).toMatchObject({
      label: "Account region",
      control: "select",
      options: [
        { label: "Global", value: "global" },
        { label: "Mainland China", value: "cn" },
      ],
    });
    expect(definition?.environmentFields).toEqual([
      expect.objectContaining({ name: "MCODE_PROVIDER_API_KEY", sensitive: true }),
    ]);
  });

  it("resolves every Kimi Code settings and API key string through the translation table", () => {
    const definition = providerClients.get(ProviderDriverKind.make("kimiCode"));
    expect(definition).toBeDefined();
    // Text missing from the table would come back as authored, without the brackets.
    const translated = ((message, values) => `[${mSource(message, values)}]`) as M;

    expect(
      deriveProviderSettingsFields(definition!, undefined, translated).map(
        ({ key, label, description }) => ({ key, label, description }),
      ),
    ).toEqual([
      {
        key: "binaryPath",
        label: "[Binary path]",
        description: "[Path to the Kimi Code (kimi) binary.]",
      },
      {
        key: "homePath",
        label: "[KIMI_CODE_HOME path]",
        description: "[Custom Kimi Code home directory. Keeps sessions and credentials separate.]",
      },
    ]);
    expect(
      definition!.environmentFields?.map((field) =>
        localizeProviderEnvironmentField(field, translated),
      ),
    ).toEqual([
      {
        name: "KIMI_API_KEY",
        label: "[Kimi API key]",
        description: "[Use an API key for this instance in place of a Kimi Code subscription.]",
        placeholder: "[Paste API key]",
        sensitive: true,
      },
    ]);
  });

  it("resolves every GLM ZCode settings and Coding Plan key string through the translation table", () => {
    const definition = providerClients.get(ProviderDriverKind.make("glmZcode"));
    expect(definition).toBeDefined();
    // Text missing from the table would come back as authored, without the brackets.
    const translated = ((message, values) => `[${mSource(message, values)}]`) as M;

    expect(
      deriveProviderSettingsFields(definition!, undefined, translated).map(
        ({ key, label, description, placeholder }) => ({ key, label, description, placeholder }),
      ),
    ).toEqual([
      {
        key: "binaryPath",
        label: "[Binary path]",
        description: "[Path to the GLM ZCode app bundle, zcode.cjs runtime, or CLI binary.]",
        placeholder: "[ZCode.app or zcode.cjs]",
      },
      {
        key: "homePath",
        label: "[ZCODE_DATA_BASE_DIR path]",
        description: "[Custom GLM ZCode data directory. Keeps sessions and settings separate.]",
        // A path, so it stays as authored in every language.
        placeholder: "~/.zcode",
      },
    ]);
    expect(
      definition!.environmentFields?.map((field) =>
        localizeProviderEnvironmentField(field, translated),
      ),
    ).toEqual([
      {
        name: "ZAI_API_KEY",
        label: "[Z.ai Coding Plan API key]",
        description:
          "[Optional. Use a Z.ai international Coding Plan API key instead of signing in.]",
        placeholder: "[Paste API key]",
        sensitive: true,
      },
      {
        name: "BIGMODEL_API_KEY",
        label: "[BigModel Coding Plan API key]",
        description: "[Optional. Use a BigModel China Coding Plan API key instead of signing in.]",
        placeholder: "[Paste API key]",
        sensitive: true,
      },
    ]);
  });

  it("preserves unknown config keys while omitting empty configurable fields", () => {
    const opencode = providerClients.get(ProviderDriverKind.make("opencode"));
    expect(opencode).toBeDefined();

    const serverUrl = deriveProviderSettingsFields(opencode!).find(
      (field) => field.key === "serverUrl",
    );
    expect(serverUrl).toBeDefined();

    const next = nextProviderConfigWithFieldValue(
      { forkOwned: 1, serverUrl: "http://127.0.0.1:4096" },
      serverUrl!,
      "",
    );

    expect(next).toEqual({ forkOwned: 1 });
  });

  it("shows Antigravity credential fields only for the sign-in methods that read them, or while set", () => {
    const antigravity = providerClients.get(ProviderDriverKind.make("antigravity"));
    expect(antigravity).toBeDefined();
    const keysFor = (value?: unknown) =>
      deriveProviderSettingsFields(antigravity!, value).map((field) => field.key);

    expect(keysFor({})).toEqual(["authMethod", "binaryPath"]);
    expect(
      keysFor({
        authMethod: "oauth-personal",
        apiKey: { provider: "vault", reference: "antigravity" },
        gcpLocation: "us-central1",
      }),
    ).toEqual(["authMethod", "apiKey", "gcpLocation", "binaryPath"]);
    expect(keysFor({ authMethod: "oauth-business" })).toEqual([
      "authMethod",
      "gcpProject",
      "gcpLocation",
      "binaryPath",
    ]);
    expect(keysFor({ authMethod: "gemini-api-key" })).toEqual([
      "authMethod",
      "apiKey",
      "binaryPath",
    ]);
    expect(keysFor({ authMethod: "agent-platform" })).toEqual([
      "authMethod",
      "apiKey",
      "gcpProject",
      "gcpLocation",
      "binaryPath",
    ]);
    expect(keysFor()).toEqual(["authMethod", "apiKey", "gcpProject", "gcpLocation", "binaryPath"]);
  });

  it("does not store a text value its field's schema rejects", () => {
    const claude = providerClients.get(ProviderDriverKind.make("claudeAgent"));
    expect(claude).toBeDefined();
    const autoCompactWindow = deriveProviderSettingsFields(claude!).find(
      (field) => field.key === "autoCompactWindow",
    );
    expect(autoCompactWindow).toBeDefined();

    for (const invalid of ["300k", "50000"]) {
      expect(
        nextProviderConfigWithFieldValue({ launchArgs: "--x" }, autoCompactWindow!, invalid),
      ).toEqual({ launchArgs: "--x" });
    }
    expect(
      nextProviderConfigWithFieldValue({ launchArgs: "--x" }, autoCompactWindow!, "300000"),
    ).toEqual({ launchArgs: "--x", autoCompactWindow: "300000" });
  });

  it("stores false boolean fields when true is the default", () => {
    const next = nextProviderConfigWithFieldValue(
      undefined,
      {
        key: "experimental",
        control: "switch",
        label: "Experimental",
        clearWhenEmpty: "omit",
        defaultBooleanValue: true,
      },
      false,
    );

    expect(next).toEqual({ experimental: false });
  });
});

describe("reconcileRowsDraft", () => {
  let nextId = 0;
  const toRows = (values: ReadonlyArray<string>) =>
    values.map((value) => ({ id: nextId++, value }));
  const equal = (left: ReadonlyArray<string>, right: ReadonlyArray<string>) =>
    left.length === right.length && left.every((value, index) => value === right[index]);

  it("keeps rows when an equal value arrives with a new identity", () => {
    const draft = seedRowsDraft(["a"], toRows);
    expect(reconcileRowsDraft(draft, ["a"], equal, toRows)).toBe(draft);
  });

  it("keeps row ids when the published value echoes back", () => {
    const seeded = seedRowsDraft(["a"], toRows);
    const edited = { rows: [...seeded.rows, { id: 99, value: "" }], seen: seeded.seen };
    const draft = { ...edited, lastPublished: ["a", ""] };
    const next = reconcileRowsDraft(draft, ["a", ""], equal, toRows);
    expect(next.rows).toBe(draft.rows);
    expect(next.seen).toEqual(["a", ""]);
    expect(next.lastPublished).toBeUndefined();
  });

  it("reseeds rows when the value changes from outside", () => {
    const draft = { ...seedRowsDraft(["a"], toRows), lastPublished: ["b"] };
    const next = reconcileRowsDraft(draft, ["c"], equal, toRows);
    expect(next.rows.map((row) => row.value)).toEqual(["c"]);
    expect(next.lastPublished).toBeUndefined();
  });
});

describe("toCommandArgumentRows", () => {
  it("keeps row ids across an outside edit unless a duplicate value lost a copy", () => {
    const rows = toCommandArgumentRows(["--a", "--b", "--x", "--x"]);
    const ids = rows.map((row) => row.id);

    expect(toCommandArgumentRows(["--b", "--x", "--x"], rows).map((row) => row.id)).toEqual(
      ids.slice(1),
    );
    const afterDuplicateRemoved = toCommandArgumentRows(["--a", "--b", "--x"], rows);
    expect(afterDuplicateRemoved.map((row) => row.id).slice(0, 2)).toEqual(ids.slice(0, 2));
    expect(ids).not.toContain(afterDuplicateRemoved[2]!.id);
  });
});
