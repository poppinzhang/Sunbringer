import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Lockfile from "proper-lockfile";
import type { KimiSlot } from "./config.ts";

export const Credential = Schema.Struct({
  access_token: Schema.String,
  refresh_token: Schema.optionalKey(Schema.String),
  expires_at: Schema.optionalKey(Schema.Number),
  expires_in: Schema.optionalKey(Schema.Number),
  token_type: Schema.optionalKey(Schema.String),
  scope: Schema.optionalKey(Schema.String),
  revoked_reason_code: Schema.optionalKey(Schema.String),
});
export type Credential = typeof Credential.Type;
const encodeWire = Schema.encodeEffect(Schema.fromJsonString(Credential));
const readWire = Schema.decodeUnknownEffect(Schema.fromJsonString(Credential));
const tokenResponse = Schema.decodeUnknownEffect(
  Schema.Struct({
    ...Credential.fields,
    access_token: Schema.NonEmptyString,
    expires_in: Schema.Number,
  }),
);
export const tokenFromResponse = Effect.fn("KimiCode.tokenFromResponse")(function* (
  body: unknown,
  previous?: Credential,
) {
  const token = yield* tokenResponse(body);
  return {
    access_token: token.access_token,
    refresh_token: token.refresh_token ?? previous?.refresh_token ?? "",
    expires_at: Math.floor((yield* Clock.currentTimeMillis) / 1000) + token.expires_in,
    expires_in: token.expires_in,
    scope: token.scope ?? previous?.scope ?? "",
    token_type: token.token_type ?? previous?.token_type ?? "Bearer",
  };
});

export const credentialPath = (home: string, slot: Pick<KimiSlot, "storageName">) =>
  Path.Path.useSync((p) => p.join(home, "credentials", slot.storageName + ".json"));
export const hasCredentialFile = Effect.fn("KimiCode.hasCredentialFile")(function* (
  home: string,
  slot: Pick<KimiSlot, "storageName">,
) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs
    .exists(yield* credentialPath(home, slot))
    .pipe(Effect.orElseSucceed(() => false));
});
export const readCredential = Effect.fn("KimiCode.readCredential")(function* (
  home: string,
  slot: Pick<KimiSlot, "storageName">,
) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.readFileString(yield* credentialPath(home, slot)).pipe(
    Effect.flatMap(readWire),
    Effect.catchIf(
      (e) => e._tag === "PlatformError" && e.reason._tag === "NotFound",
      () => Effect.undefined,
    ),
  );
});
const isManagedCredentialFileName = (fileName: string): boolean =>
  fileName === "kimi-code.json" || /^kimi-code-env-[0-9a-f]+\.json$/u.test(fileName);
export const removeManagedCredentials = Effect.fn("KimiCode.removeManagedCredentials")(function* (
  home: string,
  activeSlot: Pick<KimiSlot, "storageName">,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = path.join(home, "credentials");
  const entries = yield* fs.readDirectory(dir).pipe(
    Effect.catchIf(
      (e) => e.reason._tag === "NotFound",
      () => Effect.succeed([] as string[]),
    ),
  );
  const storageNames = new Set<string>([activeSlot.storageName]);
  for (const entry of entries) {
    if (isManagedCredentialFileName(entry)) storageNames.add(entry.slice(0, -5));
  }
  for (const storageName of storageNames) {
    const slot = { storageName };
    yield* withCredentialLock(
      home,
      slot,
      fs.remove(yield* credentialPath(home, slot), { force: true }),
    );
  }
});

class TokenLockError extends Schema.TaggedError<
  TokenLockError,
  { readonly brand: unique symbol }
>()("KimiTokenLockError", { busy: Schema.Boolean, cause: Schema.Defect() }) {}

// Kimi serializes refresh-token rotation across processes using proper-lockfile on this path.
export const withCredentialLock = Effect.fn("KimiCode.withCredentialLock")(function* <A, E, R>(
  home: string,
  slot: Pick<KimiSlot, "storageName">,
  operation: Effect.Effect<A, E, R>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = path.join(home, "oauth");
  yield* fs.makeDirectory(dir, { recursive: true, mode: 0o700 });
  const target = path.join(dir, slot.storageName);
  yield* fs.writeFileString(target, "", { flag: "a", mode: 0o600 });
  const compromised = yield* Deferred.make<never, TokenLockError>();
  const lock = Effect.tryPromise({
    try: () =>
      Lockfile.lock(target, {
        realpath: false,
        stale: 5000,
        onCompromised: (cause) => {
          Deferred.doneUnsafe(compromised, Effect.fail(new TokenLockError({ busy: false, cause })));
        },
      }),
    catch: (cause) =>
      new TokenLockError({ busy: (cause as NodeJS.ErrnoException)?.code === "ELOCKED", cause }),
  }).pipe(
    Effect.retry({ times: 80, schedule: Schedule.spaced("150 millis"), while: (e) => e.busy }),
  );
  yield* Effect.acquireRelease(lock, (release) =>
    Effect.tryPromise({
      try: () => release(),
      catch: (cause) => new TokenLockError({ busy: false, cause }),
    }).pipe(Effect.ignore),
  );
  return yield* Effect.raceFirst(operation, Deferred.await(compromised));
}, Effect.scoped);

export const saveCredential = Effect.fn("KimiCode.saveCredential")(function* (
  home: string,
  slot: Pick<KimiSlot, "storageName">,
  token: Credential,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = yield* credentialPath(home, slot);
  const dir = path.dirname(file);
  yield* fs.makeDirectory(dir, { recursive: true, mode: 0o700 });
  yield* fs.chmod(dir, 0o700);
  yield* Effect.scoped(
    Effect.gen(function* () {
      const temp = yield* fs.makeTempFileScoped({ directory: dir, prefix: ".credential-" });
      yield* fs.chmod(temp, 0o600);
      yield* fs.writeFileString(temp, yield* encodeWire(token));
      yield* fs.rename(temp, file);
    }),
  );
});

const ascii = (value: string) =>
  [...value]
    .filter((c) => c >= " " && c <= "~")
    .join("")
    .trim() || "unknown";
export const deviceHeaders = Effect.fn("KimiCode.deviceHeaders")(function* (
  home: string,
  version: string | null,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(home, "device_id");
  const id = yield* fs.readFileString(file).pipe(
    Effect.catchIf(
      (e) => e.reason._tag === "NotFound",
      () =>
        Effect.gen(function* () {
          yield* fs.makeDirectory(home, { recursive: true, mode: 0o700 });
          const uuid = yield* (yield* SecureRandom.SecureRandom).uuidV4();
          // Linking a complete temp file publishes exactly one identity across simultaneous first requests.
          return yield* Effect.scoped(
            Effect.gen(function* () {
              const temp = yield* fs.makeTempFileScoped({ directory: home, prefix: ".device-" });
              yield* fs.chmod(temp, 0o600);
              yield* fs.writeFileString(temp, uuid);
              return yield* fs.link(temp, file).pipe(
                Effect.as(uuid),
                Effect.catchIf(
                  (e) => e.reason._tag === "AlreadyExists",
                  () => fs.readFileString(file),
                ),
              );
            }),
          );
        }),
    ),
  );
  const cliVersion = version ?? "2.9.0";
  return {
    "User-Agent": "kimi-code-cli/" + cliVersion,
    "X-Msh-Platform": "kimi_code_cli",
    "X-Msh-Version": cliVersion,
    "X-Msh-Device-Name": ascii(yield* HostProcess.Hostname),
    "X-Msh-Device-Model": ascii(
      (yield* HostProcess.Platform) + " " + (yield* HostProcess.Architecture),
    ),
    "X-Msh-Os-Version": ascii(yield* HostProcess.KernelRelease),
    "X-Msh-Device-Id": ascii(id),
    Accept: "application/json",
  };
});

export const sendJson = Effect.fn("KimiCode.sendJson")(function* (
  request: HttpClientRequest.HttpClientRequest,
) {
  const client = yield* HttpClient.HttpClient;
  const response = yield* client.execute(request);
  return {
    status: response.status,
    body: yield* response.json.pipe(Effect.orElseSucceed(() => null)),
  };
}, Effect.timeout("8 seconds"));

export const oauthPost = (
  slot: KimiSlot,
  endpoint: "token" | "device_authorization",
  headers: Record<string, string>,
  fields: Record<string, string>,
) =>
  sendJson(
    HttpClientRequest.post(slot.oauthHost + "/api/oauth/" + endpoint).pipe(
      HttpClientRequest.setHeaders(headers),
      HttpClientRequest.bodyUrlParams({
        client_id: "17e5f671-d194-4dfb-9706-5516cb48c098",
        ...fields,
      }),
    ),
  );
export const oauthError = Schema.decodeUnknownOption(Schema.Struct({ error: Schema.String }));
