import { describe, expect, it } from "vite-plus/test";

import {
  isSecretName,
  secretName,
  secretPlaceholder,
  secretPlaceholderNames,
  withStoredSecretsNote,
} from "./secretPlaceholders.ts";

const name = secretName("API_KEY", "ab2cd3ef");

describe("withStoredSecretsNote", () => {
  it("tells the model how to use the placeholders in a message", () => {
    const text = `deploy with ${secretPlaceholder(name)}`;

    const noted = withStoredSecretsNote(text);

    expect(noted.endsWith(`\n\n${text}`)).toBe(true);
    expect(noted).toContain("placeholders: {{API_KEY_ab2cd3ef}}.");
    expect(noted).toContain("`run_with_secrets` MCP tool");
    expect(noted).toContain("`$API_KEY_ab2cd3ef`");
  });

  it("leaves a message without placeholders as written", () => {
    for (const text of ["fix the build", "render {{title}} in the template", "use {{API_KEY}}"]) {
      expect(withStoredSecretsNote(text)).toBe(text);
    }
  });

  it("keeps a leading command first so the provider still runs it", () => {
    const text = `/deploy ${secretPlaceholder(name)}`;

    expect(withStoredSecretsNote(text)).toBe(text);
  });
});

describe("secretPlaceholderNames", () => {
  it("lists each stored secret once, in the order a message mentions them", () => {
    const token = secretName("TOKEN", "zzzzzzzz");

    expect(secretPlaceholderNames(`{{${token}}} then {{${name}}} then {{${token}}} again`)).toEqual(
      [token, name],
    );
  });
});

describe("isSecretName", () => {
  it("accepts only names Sunbringer makes", () => {
    expect(isSecretName(name)).toBe(true);
    for (const other of ["PATH", "API_KEY", "API_KEY_AB2CD3EF", "HOME_ab2cd3ef", `${name}x`]) {
      expect(isSecretName(other)).toBe(false);
    }
  });
});
