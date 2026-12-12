import { describe, expect, it } from "vite-plus/test";

import { detectSecrets } from "./secretDetection.ts";

const found = (text: string) =>
  detectSecrets(text).map(({ kind, start, end }) => [kind, text.slice(start, end)]);

// Assembled at run time so no scanner reads these as leaked credentials.
const random = "a1B2c3D4e5F6g7H8".repeat(4);
const githubToken = `ghp_${random.slice(0, 36)}`;
const anthropicKey = `sk-ant-${random.slice(0, 40)}`;
const awsKey = ["AKIA", "A1B2C3D4E5F6G7H8"].join("");
const jwt = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", random.slice(0, 43)].join(".");

describe("detectSecrets", () => {
  it("finds a key by its prefix wherever it stands", () => {
    expect(found(`deploy with ${githubToken} please`)).toEqual([["API_KEY", githubToken]]);
    expect(found(`key: ${anthropicKey}`)).toEqual([["API_KEY", anthropicKey]]);
    expect(found(`(${awsKey})`)).toEqual([["API_KEY", awsKey]]);
    expect(found(`Bearer ${jwt}`)).toEqual([["TOKEN", jwt]]);
  });

  it("finds a whole private key block", () => {
    const block = `-----BEGIN OPENSSH PRIVATE KEY-----\n${random}\n-----END OPENSSH PRIVATE KEY-----`;
    expect(found(`use this:\n${block}\nthanks`)).toEqual([["PRIVATE_KEY", block]]);
  });

  it("finds the value after a secret's name", () => {
    expect(found("DB_PASSWORD=hunter2pass9")).toEqual([["SECRET", "hunter2pass9"]]);
    expect(found('"apiKey": "AbC123dEf456GhI789"')).toEqual([["SECRET", "AbC123dEf456GhI789"]]);
    expect(found("SERVICE_X_KEY=AbC123dEf456")).toEqual([["SECRET", "AbC123dEf456"]]);
    expect(found("the password: Passw0rd123.")).toEqual([["SECRET", "Passw0rd123"]]);
    expect(found("UI_PASSWORD= UI_TOKEN=t0k3nValue2")).toEqual([["SECRET", "t0k3nValue2"]]);
  });

  it("finds a secret named in Chinese", () => {
    expect(found("服务器密码是 hunter2，帮我登录")).toEqual([["PASSWORD", "hunter2"]]);
    expect(found("密钥为12231241")).toEqual([["SECRET", "12231241"]]);
    expect(found("token 是 abc123xyz")).toEqual([["SECRET", "abc123xyz"]]);
  });

  it("finds a URL's password and a header's credential", () => {
    expect(found("postgres://app:s3cretPass@db.example.com:5432/x")).toEqual([
      ["PASSWORD", "s3cretPass"],
    ]);
    expect(found(`Authorization: Bearer ${random.slice(0, 24)}`)).toEqual([
      ["SECRET", random.slice(0, 24)],
    ]);
  });

  it("leaves code, paths, versions and stand-ins as written", () => {
    for (const text of [
      "access_token = get_access_token_v2",
      "const secretKey = fromBase64Url(raw2)",
      "see internal/auth/token.go:L643-669.",
      "PRIVATE_KEY_PATH=~/.ssh/id_ed25519",
      '"js-tokens": "^4.0.0-beta.1"',
      '"access_token_expires_at": "2026-08-30T11:44:31+08:00"',
      "password=${DB_PASSWORD}",
      "api_key=<your-key-here>",
      "token=********",
      "max_tokens: 4096",
      "env -i UI_PASSWORD= UI_ADDR=127.0.0.1:39117 ./syncer serve",
      "密钥为 2048 位",
      "postgres://postgres:postgres@localhost/app",
      "git@github.com:acme/app.git",
      "https://example.com/news/sk-hynix-third-quarter-profit-report.html",
      "Authorization: the user must sign in first",
      "use `{{API_KEY_abcd2345}}` as $API_KEY_abcd2345",
    ]) {
      expect(found(text), text).toEqual([]);
    }
  });

  it("keeps an id under a name that finds data", () => {
    const uuid = "3f2504e0-4f89-41d3-9a0c-0305e82c3301";
    expect(found(`cache_key=${uuid}`)).toEqual([]);
    expect(found(`next_page_token: ${uuid}`)).toEqual([]);
    expect(found(`refresh_token=${uuid}`)).toEqual([["SECRET", uuid]]);
  });

  // A pattern that re-reads the run from every position would take minutes here, not the
  // test's timeout.
  it("reads a long run of letters once", () => {
    const blob = "QUJD".repeat(50_000);
    expect(found(`${blob} token ${blob}`)).toEqual([]);
  });
});
