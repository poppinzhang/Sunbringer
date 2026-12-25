import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderSetupError, type ProviderAuthMethod } from "@t3tools/contracts/providerSetup";
import { loadProviderModule } from "@t3tools/provider-core/server/lazyAdapter";
import * as ProviderAuthFlow from "@t3tools/provider-core/server/providerAuthFlow";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { readKimiConfig, resolveSlot, type KimiEnvironment, type KimiRegion } from "./config.ts";
import {
  credentialPath,
  deviceHeaders,
  oauthError,
  oauthPost,
  readCredential,
  removeManagedCredentials,
  saveCredential,
  tokenFromResponse,
  withCredentialLock,
} from "./credentials.ts";

const isSetupError = Schema.is(ProviderSetupError);
const methods = [
  {
    id: "mainland-cn",
    name: "Kimi Code (kimi.com)",
    description: "Sign in with a Kimi Code subscription on kimi.com.",
    type: "agent",
  },
  {
    id: "global",
    name: "Kimi Code Global (kimi.ai)",
    description: "Sign in with a Kimi Code subscription on kimi.ai.",
    type: "agent",
  },
] satisfies ReadonlyArray<ProviderAuthMethod>;
const decodeDevice = Schema.decodeUnknownOption(
  Schema.Struct({
    device_code: Schema.NonEmptyString,
    user_code: Schema.NonEmptyString,
    verification_uri: Schema.optionalKey(Schema.String),
    verification_uri_complete: Schema.optionalKey(Schema.String),
    expires_in: Schema.Finite.check(Schema.isGreaterThan(0)),
    interval: Schema.optionalKey(Schema.Number),
  }),
);

export const makeKimiCodeAuth = Effect.fn("KimiCode.makeAuth")(function* (input: {
  instanceId: ProviderInstanceId;
  binaryPath: string;
  cwd: string;
  env: KimiEnvironment;
  version: Effect.Effect<string | null>;
  onChanged: Effect.Effect<void>;
}) {
  const { env, instanceId } = input;
  const home = env.KIMI_CODE_HOME;
  const services = yield* Effect.context<
    | Digest.Digest
    | FileSystem.FileSystem
    | Path.Path
    | SecureRandom.SecureRandom
    | HttpClient.HttpClient
    | ChildProcessSpawner.ChildProcessSpawner
  >();
  const error = (operation: string, detail: string) =>
    new ProviderSetupError({ instanceId, operation, detail });
  const readConfig = readKimiConfig(env).pipe(
    Effect.provide(services),
    Effect.mapError(() => error("setup", "Could not read the Kimi Code configuration.")),
  );
  const authenticate = Effect.fn("KimiCode.authenticate")(
    function* (method: string, flow: ProviderAuthFlow.ProviderAuthFlowContext) {
      if (method !== "mainland-cn" && method !== "global")
        return yield* error("start", "Choose a Kimi Code sign-in region.");
      const { config } = yield* readConfig;
      const slot = yield* resolveSlot(config, undefined, env, method);
      const headers = yield* deviceHeaders(home, yield* input.version);
      const start = yield* oauthPost(slot, "device_authorization", headers, {});
      const challenge = decodeDevice(start.body);
      if (start.status !== 200 || Option.isNone(challenge))
        return yield* error("start", "Kimi could not issue a device code. Try signing in again.");
      const device = challenge.value;
      const url = device.verification_uri_complete || device.verification_uri;
      if (
        !url ||
        !URL.canParse(url) ||
        !/^https?:$/.test(new URL(url).protocol) ||
        device.user_code.length > 256
      )
        return yield* error("start", "Kimi returned an invalid device sign-in link or code.");
      let interval = Math.max(1, device.interval ?? 5) * 1000;
      const deadline = Math.min(
        flow.expiresAt,
        (yield* Clock.currentTimeMillis) + device.expires_in * 1000,
      );
      yield* flow.setInteraction({
        type: "deviceCode",
        id: "deviceCode",
        url,
        userCode: device.user_code,
      });
      const expired = error("start", "The Kimi device code expired. Start sign-in again.");
      // oxlint-disable-next-line effecttsgo/nested-effect-gen-yield -- `return` inside the poll loop ends polling, not sign-in.
      const token = yield* Effect.gen(function* () {
        while (true) {
          const remaining = deadline - (yield* Clock.currentTimeMillis);
          if (remaining <= 0) return yield* expired;
          yield* Effect.sleep(Math.min(interval, remaining));
          const left = deadline - (yield* Clock.currentTimeMillis);
          if (left <= 0) return yield* expired;
          const polled = yield* oauthPost(slot, "token", headers, {
            grant_type: "urn:ietf:params:oauth:grant-type:device_code",
            device_code: device.device_code,
          }).pipe(Effect.timeoutOption(left), Effect.result);
          if (Result.isFailure(polled)) continue;
          if (Option.isNone(polled.success)) return yield* expired;
          const result = polled.success.value;
          if (result.status === 200) return yield* tokenFromResponse(result.body);
          if (result.status >= 500 || result.status === 429) continue;
          const code = Option.getOrUndefined(oauthError(result.body))?.error;
          if (code === "slow_down") interval += 5000;
          else if (code === "expired_token") return yield* expired;
          else if (code === "access_denied")
            return yield* error("start", "Kimi sign-in was denied.");
          else if (code !== "authorization_pending")
            return yield* error("start", "Kimi could not complete device sign-in.");
        }
      });
      yield* flow.verifying;
      const fs = yield* FileSystem.FileSystem;
      const previous = yield* withCredentialLock(
        home,
        slot,
        Effect.gen(function* () {
          const existing = yield* readCredential(home, slot).pipe(
            Effect.orElseSucceed(() => undefined),
          );
          yield* saveCredential(home, slot, token);
          return existing;
        }),
      );
      const rollbackCredential = withCredentialLock(
        home,
        slot,
        previous
          ? saveCredential(home, slot, previous)
          : fs.remove(yield* credentialPath(home, slot), { force: true }),
      ).pipe(Effect.ignore);
      const command = yield* resolveSpawnCommand(input.binaryPath, ["login", "--region", method], {
        env,
      }).pipe(Effect.tapError(() => rollbackCredential));
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const code = yield* Effect.scoped(
        spawner.exitCode(
          ChildProcess.make(command.command, command.args, {
            shell: command.shell,
            env,
            extendEnv: false,
            stdin: "ignore",
            stdout: "ignore",
            stderr: "ignore",
            forceKillAfter: "1 second",
          }),
        ),
      ).pipe(
        Effect.timeout("30 seconds"),
        Effect.orElseSucceed(() => -1),
      );
      if (code !== 0) {
        yield* rollbackCredential;
        return yield* error(
          "verify",
          "Kimi signed in but could not provision its model configuration. Check the CLI installation and try again.",
        );
      }
      yield* input.onChanged;
    },
    Effect.provide(services),
    Effect.mapError((cause) =>
      isSetupError(cause)
        ? cause
        : error(
            "start",
            "Could not complete Kimi Code sign-in. Check the connection and your Kimi home directory.",
          ),
    ),
  );

  const logout = Effect.fn("KimiCode.logout")(
    function* () {
      const { slot } = yield* readConfig;
      // Capture the slot before native logout removes it from config.toml.
      yield* Effect.scoped(
        loadProviderModule(() => import("@t3tools/provider-acp/server/AcpSessionRuntime")).pipe(
          Effect.flatMap(({ make }) =>
            make({
              spawn: { command: input.binaryPath, args: ["acp"], env, cwd: input.cwd },
              cwd: input.cwd,
              clientInfo: { name: "sunbringer", version: "1" },
            }),
          ),
          Effect.flatMap((runtime) => runtime.logout),
        ),
      ).pipe(Effect.timeout("30 seconds"), Effect.ignore);
      yield* removeManagedCredentials(home, slot);
      yield* input.onChanged;
    },
    Effect.provide(services),
    Effect.mapError(() => error("logout", "Could not sign out of the active Kimi Code account.")),
  );
  const preferredMethods = readConfig.pipe(
    Effect.map(({ slot }) => {
      const region: KimiRegion = slot.region;
      return methods.toSorted((a, b) => Number(b.id === region) - Number(a.id === region));
    }),
  );
  return yield* ProviderAuthFlow.make({
    instanceId,
    credentialBinding: { owner: "provider", key: "kimiCode:home:" + home },
    methods: preferredMethods,
    refreshMethodsAfterAuth: true,
    authenticate,
    logout: logout(),
    timeoutMs: 15 * 60_000,
  });
});
