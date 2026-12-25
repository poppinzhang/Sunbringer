import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import type {
  ProviderInstanceId,
  ResolvedProviderInstanceEnvironment,
} from "@t3tools/contracts/providerInstance";
import { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import { ProviderHost } from "@t3tools/provider-core/server/ProviderHost";
import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Digest from "effect/crypto/Digest";
import * as Headers from "effect/http/Headers";
import * as HttpClient from "effect/http/HttpClient";
import * as Request from "effect/http/HttpClientRequest";

const Family = Schema.Literals(["zai", "bigmodel"]);
export type GlmZcodeFamily = typeof Family.Type;
const nonblank = TrimmedNonEmptyString;
const Location = Schema.Struct({ orgId: nonblank, projectId: nonblank, apiKeyId: nonblank });
export type GlmZcodeLocation = typeof Location.Type;
const OAuth = Schema.Struct({
  mode: Schema.Literal("oauth"),
  family: Family,
  zcodeJwtToken: nonblank,
  rawFamilyToken: nonblank,
  businessToken: Schema.optionalKey(nonblank),
  businessTokenExpiresAtMs: Schema.optionalKey(Schema.Finite),
  refreshToken: Schema.optionalKey(nonblank),
  user: Schema.Struct({
    userId: nonblank,
    email: Schema.optionalKey(nonblank),
    name: Schema.optionalKey(nonblank),
  }),
  accountIdentity: nonblank,
  sessionRevision: nonblank,
  generation: Schema.Int,
  location: Schema.optionalKey(Location),
});
export type GlmZcodeOAuthCredential = typeof OAuth.Type;
const ApiKey = Schema.Struct({
  mode: Schema.Literal("api-key"),
  family: Family,
  apiKey: nonblank,
  generation: Schema.Int,
});
export const GlmZcodeCredential = Schema.Union([OAuth, ApiKey]);
export type GlmZcodeCredential = typeof GlmZcodeCredential.Type;

export const accountProviderIdForFamily = (family: GlmZcodeFamily) =>
  `account:${family}-individual-coding-plan`;
export const staticProviderIdForFamily = (family: GlmZcodeFamily) => `sunbringer-${family}-api`;
export const businessOriginForFamily = (family: GlmZcodeFamily) =>
  family === "zai" ? "https://api.z.ai" : "https://bigmodel.cn";
export const keyPageUrlForFamily = (family: GlmZcodeFamily) =>
  family === "zai"
    ? "https://z.ai/manage-apikey/apikey-list"
    : "https://bigmodel.cn/coding-plan/personal/overview";

export function instanceApiKey(
  environment: ResolvedProviderInstanceEnvironment,
  windows = false,
): typeof ApiKey.Type | undefined {
  const env = Object.fromEntries(
    environment.map(({ name, value }) => [windows ? name.toUpperCase() : name, value.trim()]),
  );
  for (const [name, family] of [
    ["ZAI_API_KEY", "zai"],
    ["BIGMODEL_API_KEY", "bigmodel"],
  ] as const) {
    if (env[name]) return { mode: "api-key", family, apiKey: env[name], generation: 0 };
  }
  return undefined;
}

const credentialJson = Schema.fromJsonString(GlmZcodeCredential);
const decodeCredential = Schema.decodeEffect(credentialJson);
const encodeCredential = Schema.encodeEffect(credentialJson);
export const makeGlmZcodeCredentials = Effect.fn("GlmZcode.credentials")(function* (
  instanceId: ProviderInstanceId,
) {
  const host = yield* ProviderHost;
  const store = yield* host.credentials("glm-zcode", instanceId);
  const lock = yield* Semaphore.make(1);
  const error = () =>
    new ProviderSetupError({
      instanceId,
      operation: "credentials",
      detail: "Could not access the saved GLM ZCode sign-in.",
    });
  const get = Effect.gen(function* () {
    const bytes = yield* store.get;
    if (Option.isSome(bytes)) return yield* decodeCredential(new TextDecoder().decode(bytes.value));
    return undefined;
  }).pipe(Effect.mapError(error));
  const save = (value: GlmZcodeCredential) =>
    encodeCredential(value).pipe(
      Effect.flatMap((json) => store.set(new TextEncoder().encode(json))),
      Effect.mapError(error),
    );
  return {
    binding: store.binding,
    get,
    save,
    remove: store.remove.pipe(Effect.mapError(error)),
    withLock: lock.withPermit,
    updateOAuth: (next: GlmZcodeOAuthCredential) =>
      lock.withPermit(
        Effect.gen(function* () {
          const active = yield* get;
          if (
            active?.mode !== "oauth" ||
            active.sessionRevision !== next.sessionRevision ||
            active.generation !== next.generation
          )
            return yield* new ProviderSetupError({
              instanceId,
              operation: "credentials",
              detail: "The GLM ZCode account changed during the request.",
            });
          yield* save(next);
        }),
      ),
  };
});
export type GlmZcodeCredentials = Effect.Success<ReturnType<typeof makeGlmZcodeCredentials>>;

export const sha256Hex = (value: string) =>
  Digest.Digest.use((digest) => digest.digestHex(Digest.sha256, new TextEncoder().encode(value)));
export const object = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
export const stringValue = (value: unknown) =>
  typeof value === "string" ? value.trim() || undefined : undefined;
export const finite = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);
export const successStatus = (status: number) => status >= 200 && status < 300;
export const validEnvelope = (body: Record<string, unknown>) =>
  body.success !== false && (body.code == null || body.code === 0 || body.code === 200);

export class GlmZcodeHttpError extends Schema.TaggedError<
  GlmZcodeHttpError,
  { readonly brand: unique symbol }
>()("GlmZcodeHttpError", {
  reason: Schema.Literals(["network", "timeout"]),
  cause: Schema.optional(Schema.Defect()),
}) {}
const decodeJson = Schema.decodeOption(Schema.fromJsonString(Schema.Unknown));
export const GlmZcodeRequestTimeoutMs = Context.Reference<number>("glmZcode/RequestTimeoutMs", {
  defaultValue: () => 15_000,
});
export const requestJson = Effect.fn("GlmZcode.requestJson")(
  function* (url: string, headers: Record<string, string>, body?: Record<string, unknown>) {
    let req = (body ? Request.post(url) : Request.get(url)).pipe(Request.setHeaders(headers));
    if (body) req = req.pipe(Request.bodyJsonUnsafe(body));
    const client = yield* HttpClient.HttpClient;
    const res = yield* client
      .execute(req)
      .pipe(
        Effect.updateService(Headers.CurrentRedactedNames, (names) => [
          ...names,
          "x-bigmodel-authorization",
        ]),
      );
    const data = yield* collectUint8StreamText({ stream: res.stream, maxBytes: 65536 });
    const parsed =
      !data.truncated && !data.invalidUtf8
        ? Option.getOrUndefined(decodeJson(data.text))
        : undefined;
    return { status: res.status, body: object(parsed), retryAfter: res.headers["retry-after"] };
  },
  Effect.mapError((cause) => new GlmZcodeHttpError({ reason: "network", cause })),
  (request) =>
    Effect.flatMap(GlmZcodeRequestTimeoutMs, (duration) =>
      Effect.timeoutOrElse(request, {
        duration,
        orElse: () => Effect.fail(new GlmZcodeHttpError({ reason: "timeout" })),
      }),
    ),
);
