import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderSetupError, type ProviderAuthMethod } from "@t3tools/contracts/providerSetup";
import * as ProviderAuthFlow from "@t3tools/provider-core/server/providerAuthFlow";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as SecureRandom from "effect/crypto/SecureRandom";
import type * as HttpClient from "effect/http/HttpClient";
import {
  finite,
  keyPageUrlForFamily,
  object,
  requestJson,
  stringValue,
  successStatus,
  type GlmZcodeCredential,
  type GlmZcodeCredentials,
  type GlmZcodeFamily,
  type GlmZcodeOAuthCredential,
} from "./credentials.ts";
import type { GlmZcodePatManager } from "./pat.ts";
import { writePersonalProviderConfig } from "./runtime.ts";
import { probeGlmZcodeQuota } from "./usageLimits.ts";

const methods: readonly ProviderAuthMethod[] = [
  {
    id: "zai-subscription",
    type: "agent",
    name: "Z.ai subscription",
    description: "Sign in via browser with an international Z.ai Coding Plan.",
  },
  {
    id: "bigmodel-subscription",
    type: "agent",
    name: "BigModel subscription",
    description: "Sign in via browser with a China mainland BigModel Coding Plan.",
  },
  {
    id: "zai-api-key",
    type: "credentials",
    name: "Z.ai API key",
    description: "Use a Z.ai Coding Plan API key (" + keyPageUrlForFamily("zai") + ").",
  },
  {
    id: "bigmodel-api-key",
    type: "credentials",
    name: "BigModel API key",
    description: "Use a BigModel Coding Plan API key (" + keyPageUrlForFamily("bigmodel") + ").",
  },
];
const oauthOrigin = "https://zcode.z.ai/api/v1/oauth/cli/";
export const makeGlmZcodeAuth = Effect.fn("GlmZcode.makeAuth")(function* (input: {
  instanceId: ProviderInstanceId;
  credentials: GlmZcodeCredentials;
  patManager: GlmZcodePatManager;
  personalConfigPath: string;
  onChanged: Effect.Effect<void>;
}) {
  const { credentials, patManager, instanceId } = input;
  const services = yield* Effect.context<
    HttpClient.HttpClient | FileSystem.FileSystem | Path.Path
  >();
  const random = yield* SecureRandom.SecureRandom;
  const error = (operation: string, detail: string) =>
    new ProviderSetupError({ instanceId, operation, detail });
  const config = (c: GlmZcodeCredential | undefined) =>
    writePersonalProviderConfig(input.personalConfigPath, c).pipe(
      Effect.provide(services),
      Effect.mapError(() =>
        error("credentials", "Could not update the private ZCode provider configuration."),
      ),
    );
  const commit = (next: GlmZcodeCredential | undefined) =>
    credentials
      .withLock(
        Effect.gen(function* () {
          const previous = yield* credentials.get;
          yield* config(next);
          yield* (next ? credentials.save(next) : credentials.remove).pipe(
            Effect.onError(() => config(previous).pipe(Effect.ignore)),
          );
          yield* patManager.invalidateGeneration();
        }),
      )
      .pipe(Effect.uninterruptible, Effect.andThen(input.onChanged));
  const authenticate = Effect.fn("GlmZcode.authenticate")(function* (
    method: string,
    flow: ProviderAuthFlow.ProviderAuthFlowContext,
  ) {
    if (!methods.some((m) => m.id === method))
      return yield* error("start", "Choose a GLM ZCode sign-in method.");
    const family: GlmZcodeFamily = method.startsWith("zai-") ? "zai" : "bigmodel";
    const generation = yield* random.intBetween(1, Number.MAX_SAFE_INTEGER);
    if (method.endsWith("-api-key")) {
      const key = yield* Deferred.make<string>();
      yield* flow.setInteraction(
        {
          type: "credentials",
          id: "apiKey",
          fields: [
            {
              name: "apiKey",
              label: family === "zai" ? "Z.ai Coding Plan API key" : "BigModel Coding Plan API key",
              secret: true,
            },
          ],
        },
        (response) => {
          const apiKey =
            response.type === "credentials" ? response.values.apiKey?.trim() : undefined;
          return apiKey
            ? Deferred.succeed(key, apiKey).pipe(Effect.asVoid)
            : Effect.fail(error("respond", "Enter your Coding Plan API key."));
        },
      );
      const apiKey = yield* Deferred.await(key);
      yield* flow.verifying;
      const result = yield* probeGlmZcodeQuota({ family, patOrApiKey: apiKey });
      if (result.status !== "authenticated")
        return yield* error(
          "verify",
          result.status === "unauthenticated"
            ? "GLM ZCode rejected the Coding Plan API key."
            : "Could not verify a Coding Plan for this API key.",
        );
      return yield* commit({ mode: "api-key", family, apiKey, generation });
    }
    const pollToken = Buffer.from(yield* random.randomBytes(32)).toString("hex");
    const headers = { authorization: "Bearer " + pollToken };
    const init = yield* requestJson(oauthOrigin + "init", headers, { provider: family }).pipe(
      Effect.mapError(() => error("start", "Could not reach GLM ZCode to start sign-in.")),
    );
    const initData = object(init.body.data);
    const url = stringValue(initData.authorize_url);
    const flowId = stringValue(initData.flow_id);
    const interval = initData.poll_interval_sec;
    if (
      !successStatus(init.status) ||
      init.body.code !== 0 ||
      !url ||
      !URL.canParse(url) ||
      new URL(url).protocol !== "https:" ||
      !/^https:\/\//i.test(url) ||
      !flowId ||
      !finite(interval) ||
      interval < 1 ||
      !finite(initData.expires_at) ||
      (initData.server_time !== undefined && !finite(initData.server_time))
    )
      return yield* error("start", "GLM ZCode returned an invalid sign-in link or deadline.");
    const now = yield* Clock.currentTimeMillis;
    const deadline = Math.min(
      flow.expiresAt,
      now + 300000,
      now + (initData.expires_at - (initData.server_time ?? now / 1000)) * 1000,
    );
    const expired = error("start", "The GLM ZCode sign-in expired. Start sign-in again.");
    if (deadline <= now) return yield* expired;
    yield* flow.setInteraction({
      type: "browser",
      id: "oauth",
      url,
      requiresConsent: false,
      acceptsCallback: false,
    });
    const poll = Effect.gen(function* () {
      while (true) {
        if ((yield* Clock.currentTimeMillis) >= deadline) return yield* expired;
        const result = yield* requestJson(
          oauthOrigin + "poll/" + encodeURIComponent(flowId),
          headers,
        ).pipe(Effect.result);
        if (Result.isSuccess(result)) {
          const { body, status } = result.success;
          const data = object(body.data);
          if (body.code === 3004) return yield* expired;
          if (data.status === "failed")
            return yield* error("start", "GLM ZCode sign-in was declined or failed.");
          if (status !== 408 && status !== 429 && status < 500) {
            if (
              !successStatus(status) ||
              body.code !== 0 ||
              !["pending", "ready"].includes(String(data.status))
            )
              return yield* error("start", "GLM ZCode could not complete sign-in.");
            if (data.status === "ready") return data;
          }
        }
        yield* Effect.sleep(
          Math.min(interval * 1000, Math.max(0, deadline - (yield* Clock.currentTimeMillis))),
        );
      }
    });
    const data = yield* poll.pipe(
      Effect.timeoutOrElse({
        duration: deadline - (yield* Clock.currentTimeMillis),
        orElse: () => Effect.fail(expired),
      }),
    );
    const user = object(data.user);
    const tokens = object(data[family]);
    const zcodeJwtToken = stringValue(data.token);
    const rawFamilyToken = stringValue(tokens.access_token) ?? stringValue(tokens.accessToken);
    const refreshToken = stringValue(tokens.refresh_token) ?? stringValue(tokens.refreshToken);
    const userId = stringValue(user.user_id);
    if (!zcodeJwtToken || !rawFamilyToken || !userId)
      return yield* error("verify", "GLM ZCode returned incomplete account credentials.");
    yield* flow.verifying;
    const email = stringValue(user.email);
    const name = stringValue(user.name);
    const candidate: GlmZcodeOAuthCredential = {
      mode: "oauth",
      family,
      zcodeJwtToken,
      rawFamilyToken,
      ...(refreshToken ? { refreshToken } : {}),
      user: { userId, ...(email ? { email } : {}), ...(name ? { name } : {}) },
      accountIdentity: userId,
      sessionRevision: yield* random.uuidV4(),
      generation,
    };
    const material = yield* patManager
      .verifyLogin(candidate)
      .pipe(
        Effect.mapError(() =>
          error("verify", "Could not obtain a personal GLM Coding Plan project token."),
        ),
      );
    const entitlement = yield* patManager.verifyPersonalEntitlement(family, material.apiKey);
    if (entitlement === "auth_failed" || entitlement === "not_entitled")
      return yield* error(
        "verify",
        entitlement === "not_entitled"
          ? "This account has no active personal GLM Coding Plan."
          : "GLM ZCode rejected the project token. Start sign-in again.",
      );
    yield* commit(material.credential);
  }, Effect.provide(services));
  return yield* ProviderAuthFlow.make({
    instanceId,
    credentialBinding: credentials.binding,
    methods: Effect.succeed(methods),
    authenticate,
    logout: commit(undefined),
  });
});
