import type { ServerProviderAuth } from "@t3tools/contracts/server";
import * as Digest from "effect/crypto/Digest";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Path from "effect/Path";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import type { MiniMaxCodeSettings } from "../settings.ts";

export const miniMaxAccount = Effect.fn("MiniMaxCode.account")(function* (
  region: MiniMaxCodeSettings["region"],
  dataDir: string,
) {
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const namespace = region === "global" ? "en" : "cn";
  const authHome = path.resolve(dataDir, "auth");
  const directory = path.join(authHome, "prod", namespace, "mcode-public");
  const account = yield* digest
    .digest(Digest.sha256, new TextEncoder().encode(authHome + "\0mcode-public"))
    .pipe(Effect.map(Base64Url.encode), Effect.orDie);
  return {
    namespace,
    directory,
    stateFile: path.join(directory, "auth-state.json"),
    credentialFile: path.join(directory, "auth.json"),
    recordKey: `com.minimax.mcode.oauth.prod.${namespace}\0${account}`,
  };
});
export type MiniMaxAccount = Effect.Success<ReturnType<typeof miniMaxAccount>>;

const AuthState = Schema.fromJsonString(
  Schema.Struct({
    status: Schema.String,
    generation: Schema.Number,
    expiresAtMs: Schema.optionalKey(Schema.Number),
    region: Schema.optionalKey(Schema.String),
    buildEnv: Schema.optionalKey(Schema.String),
  }),
);

export const readAccountState = Effect.fn("MiniMaxCode.readAccountState")(function* (
  account: MiniMaxAccount,
) {
  const fs = yield* FileSystem.FileSystem;
  const state = yield* fs
    .readFileString(account.stateFile)
    .pipe(Effect.flatMap(Schema.decodeUnknownEffect(AuthState)), Effect.option);
  const unknown = { status: "unknown" } as const;
  if (state._tag === "None") return { auth: unknown, revision: "missing" };
  const value = state.value;
  if (
    (value.region && value.region !== account.namespace) ||
    (value.buildEnv && value.buildEnv !== "prod")
  ) {
    return { auth: unknown, revision: "mismatch" };
  }
  const revision = `${value.generation}:${value.status}`;
  const now = DateTime.toEpochMillis(yield* DateTime.now);
  const status: ServerProviderAuth["status"] =
    value.status === "authenticated" && (value.expiresAtMs === undefined || value.expiresAtMs > now)
      ? "authenticated"
      : ["anonymous", "logout_pending", "logging_out", "scope_upgrade_required"].includes(
            value.status,
          )
        ? "unauthenticated"
        : "unknown";
  return {
    revision,
    auth: { status, type: "account", label: "MiniMax account" } satisfies ServerProviderAuth,
  };
});

const Credentials = Schema.fromJsonString(
  Schema.Struct({
    schemaVersion: Schema.Literal(1),
    records: Schema.Record(Schema.String, Schema.Unknown),
  }),
);
const Credential = Schema.Struct({
  clientId: Schema.Literal("mcode-public"),
  tokenType: Schema.Literal("Bearer"),
  accessToken: Schema.NonEmptyString,
  expiresAtMs: Schema.Number,
});

const decodeCredentials = Schema.decodeUnknownEffect(Credentials);
const decodeCredential = Schema.decodeUnknownEffect(Credential);

// mcode keys records by the absolute auth home as well as region. A copied or stale record
// must never supply another instance's quota.
export const readQuotaToken = Effect.fn("MiniMaxCode.readQuotaToken")(function* (
  account: MiniMaxAccount,
) {
  const fs = yield* FileSystem.FileSystem;
  const now = DateTime.toEpochMillis(yield* DateTime.now);
  return yield* fs.readFileString(account.credentialFile).pipe(
    Effect.flatMap(decodeCredentials),
    Effect.flatMap((file) => decodeCredential(file.records[account.recordKey])),
    Effect.map((credential) =>
      credential.expiresAtMs > now
        ? ({ status: "available", token: credential.accessToken } as const)
        : ({ status: "expired" } as const),
    ),
    Effect.orElseSucceed(() => undefined),
  );
});
