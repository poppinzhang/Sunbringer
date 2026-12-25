import type {
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts/providerUsageLimits";
import type { ServerProviderAuth } from "@t3tools/contracts/server";
import {
  clampPercent,
  makeUnavailableUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Digest from "effect/crypto/Digest";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type { KimiEnvironment, KimiSlot } from "./config.ts";
import {
  type Credential,
  deviceHeaders,
  hasCredentialFile,
  oauthError,
  oauthPost,
  readCredential,
  saveCredential,
  sendJson,
  tokenFromResponse,
  withCredentialLock,
} from "./credentials.ts";

const numeric = Schema.Union([Schema.Finite, Schema.NumberFromString]);
const Window = Schema.Struct({
  used_ratio: numeric,
  reset_time: Schema.optional(Schema.NullOr(Schema.String)),
});
const Money = Schema.Struct({ priceInCents: numeric });
const BoosterWallet = Schema.Struct({
  monthlyChargeLimitEnabled: Schema.optional(Schema.Boolean),
  monthlyChargeLimit: Schema.optional(Schema.NullOr(Money)),
  monthlyUsed: Schema.optional(Schema.NullOr(Money)),
});
const UsageEnvelope = Schema.Struct({
  usages: Schema.optional(Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown))),
  boosterWallet: Schema.optional(Schema.Unknown),
});
const Profile = Schema.Struct({
  user_id: Schema.String,
  email: Schema.optional(Schema.NullOr(Schema.String)),
  workspace_name: Schema.optional(Schema.NullOr(Schema.String)),
  user_level_name: Schema.optional(Schema.NullOr(Schema.String)),
});
const decodeWindow = Schema.decodeUnknownOption(Window);
const decodeUsageEnvelope = Schema.decodeUnknownOption(UsageEnvelope);
const decodeBoosterWallet = Schema.decodeUnknownOption(BoosterWallet);
const decodeProfile = Schema.decodeUnknownOption(Profile);

function quotaWindows(payload: typeof UsageEnvelope.Type): ServerProviderUsageWindow[] {
  const entries = payload.usages ?? {};
  const windows: ServerProviderUsageWindow[] = [];
  const append = (key: string, window: Omit<ServerProviderUsageWindow, "usedPercent">) => {
    const entry = Option.getOrUndefined(decodeWindow(entries[key]));
    if (!entry || !Number.isFinite(entry.used_ratio)) return;
    const reset = entry.reset_time && Option.getOrUndefined(DateTime.make(entry.reset_time));
    windows.push({
      ...window,
      usedPercent: clampPercent(entry.used_ratio * 100),
      ...(reset ? { resetsAt: DateTime.formatIso(reset) } : {}),
    });
  };
  append("limit_5h", {
    id: "five_hour",
    kind: "session",
    label: "Session",
    windowDurationMins: 300,
  });
  append("limit_7d", {
    id: "seven_day",
    kind: "weekly",
    label: "Weekly",
    windowDurationMins: 10080,
  });
  if (entries.limit_month_total != null)
    append("limit_month_total", { id: "monthly", kind: "monthly", label: "Monthly" });
  else append("limit_month_code", { id: "monthly_code", kind: "monthly", label: "Monthly" });
  const wallet = Option.getOrUndefined(decodeBoosterWallet(payload.boosterWallet));
  const limit = wallet?.monthlyChargeLimit?.priceInCents;
  if (wallet?.monthlyChargeLimitEnabled && limit && limit > 0)
    windows.push({
      id: "monthly_spend",
      kind: "monthly",
      label: "Monthly spend",
      usedPercent: clampPercent(((wallet.monthlyUsed?.priceInCents ?? 0) / limit) * 100),
    });
  return windows;
}

export function kimiCodeUsageLimitResetAt(
  limits: ServerProviderUsageLimits | undefined,
  nowMs: number,
) {
  let latest = nowMs;
  let result: string | undefined;
  for (const window of limits?.windows ?? []) {
    if (window.usedPercent < 100 || !window.resetsAt) continue;
    const at = Date.parse(window.resetsAt);
    if (at > latest) {
      latest = at;
      result = window.resetsAt;
    }
  }
  return result;
}

export function hasExhaustedKimiUsageWindow(
  limits: ServerProviderUsageLimits | undefined,
  nowMs: number,
): boolean {
  return (limits?.windows ?? []).some((window) => {
    if (window.usedPercent < 100) return false;
    if (!window.resetsAt) return true;
    const at = Date.parse(window.resetsAt);
    return !Number.isFinite(at) || at > nowMs;
  });
}

export interface KimiAccountProfile {
  readonly auth: ServerProviderAuth;
  readonly credentialFingerprint?: string;
}

export interface KimiAccountResult {
  readonly auth: ServerProviderAuth;
  readonly usageLimits: ServerProviderUsageLimits | undefined;
  readonly profileResolved?: boolean;
}
const signedOut: KimiAccountResult = {
  auth: { status: "unauthenticated", canLogout: false },
  usageLimits: undefined,
};
const subscriber = {
  status: "authenticated",
  type: "oauth",
  label: "Kimi Code",
  canLogout: true,
} as const;

export const passiveKimiAccount = Effect.fn("KimiCode.passiveAccount")(function* (
  env: KimiEnvironment,
  slot: KimiSlot,
) {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  if (env.KIMI_API_KEY?.trim())
    return {
      auth: { status: "authenticated", type: "api_key", label: "Kimi API key" },
      usageLimits: {
        ...makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" }),
        externalUsage: { label: "Kimi Code Console", url: slot.consoleUrl },
      },
    } satisfies KimiAccountResult;
  const hasCredential = yield* hasCredentialFile(env.KIMI_CODE_HOME, slot);
  if (!hasCredential) return signedOut;
  return {
    auth: subscriber,
    usageLimits: { checkedAt, windows: [], needsUsageAccess: true },
  } satisfies KimiAccountResult;
});

class KimiRefreshError extends Schema.TaggedError<
  KimiRefreshError,
  { readonly brand: unique symbol }
>()("KimiRefreshError", { status: Schema.Number }) {}

const refresh = Effect.fn("KimiCode.refreshToken")(function* (
  home: string,
  slot: KimiSlot,
  previous: Credential,
  headers: Record<string, string>,
) {
  return yield* withCredentialLock(
    home,
    slot,
    Effect.gen(function* () {
      const current = yield* readCredential(home, slot);
      if (!current?.access_token) return undefined;
      if (
        current.access_token !== previous.access_token ||
        current.refresh_token !== previous.refresh_token ||
        current.expires_at !== previous.expires_at
      )
        return current;
      if (!current.refresh_token) return undefined;
      const response = yield* oauthPost(slot, "token", headers, {
        grant_type: "refresh_token",
        refresh_token: current.refresh_token,
      });
      if (
        response.status === 401 ||
        response.status === 403 ||
        Option.getOrUndefined(oauthError(response.body))?.error === "invalid_grant"
      )
        return undefined;
      if (response.status !== 200) return yield* new KimiRefreshError({ status: response.status });
      const token = yield* tokenFromResponse(response.body, current);
      yield* saveCredential(home, slot, token);
      return token;
    }),
  );
});

export const checkKimiAccount = Effect.fn("KimiCode.checkAccount")(function* (
  env: KimiEnvironment,
  slot: KimiSlot,
  version: string | null,
  previousProfile?: KimiAccountProfile,
) {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const unavailable = (reason: "unsupported" | "probeFailed") => ({
    ...makeUnavailableUsageLimits({ checkedAt, reason }),
    externalUsage: { label: "Kimi Code Console", url: slot.consoleUrl },
  });
  if (env.KIMI_API_KEY?.trim())
    return {
      auth: { status: "authenticated", type: "api_key", label: "Kimi API key" },
      usageLimits: unavailable("unsupported"),
    } satisfies KimiAccountResult;
  const home = env.KIMI_CODE_HOME;
  const read = yield* readCredential(home, slot).pipe(Effect.result);
  if (Result.isFailure(read))
    return {
      auth: previousProfile?.auth ?? { status: "unknown" },
      usageLimits: unavailable("probeFailed"),
    } satisfies KimiAccountResult;
  const stored = read.success;
  if (!stored?.access_token) return signedOut;
  const now = (yield* Clock.currentTimeMillis) / 1000;
  return yield* Effect.gen(function* () {
    const headers = yield* deviceHeaders(home, version);
    let token: Credential | undefined = stored;
    if ((token.expires_at ?? 0) <= now + 300 && token.refresh_token) {
      token = yield* refresh(home, slot, token, headers);
      if (!token) return signedOut;
    } else if ((token.expires_at ?? Infinity) <= now) return signedOut;
    const fetchAccount = (active: Credential) => {
      const get = (endpoint: string) =>
        sendJson(
          HttpClientRequest.get(slot.baseUrl + "/" + endpoint).pipe(
            HttpClientRequest.setHeaders(headers),
            HttpClientRequest.bearerToken(active.access_token),
          ),
        ).pipe(Effect.orElseSucceed(() => ({ status: 0, body: null })));
      return Effect.all([get("usages"), get("me")] as const, { concurrency: 2 });
    };
    let [usage, me] = yield* fetchAccount(token);
    if (usage.status === 401) {
      token = yield* refresh(home, slot, token, headers);
      if (!token) return signedOut;
      [usage, me] = yield* fetchAccount(token);
      if (usage.status === 401) return signedOut;
    }
    const profile = me.status === 200 ? Option.getOrUndefined(decodeProfile(me.body)) : undefined;
    const auth: ServerProviderAuth = profile
      ? {
          ...subscriber,
          label: profile.user_level_name?.trim() || subscriber.label,
          ...(profile.email?.trim() ? { email: profile.email.trim() } : {}),
          ...(profile.workspace_name?.trim() ? { workspaceId: profile.workspace_name.trim() } : {}),
        }
      : (previousProfile?.auth ?? subscriber);
    const parsed =
      usage.status === 200 ? Option.getOrUndefined(decodeUsageEnvelope(usage.body)) : undefined;
    const userId = profile?.user_id.trim();
    const fingerprint = userId
      ? yield* (yield* Digest.Digest).digestHex(
          Digest.sha256,
          new TextEncoder().encode("kimi-code\0" + userId),
        )
      : previousProfile?.credentialFingerprint;
    const limits = parsed
      ? { checkedAt, windows: quotaWindows(parsed) }
      : unavailable(usage.status === 404 ? "unsupported" : "probeFailed");
    return {
      auth,
      profileResolved: profile !== undefined,
      usageLimits: { ...limits, ...(fingerprint ? { credentialFingerprint: fingerprint } : {}) },
    } satisfies KimiAccountResult;
  }).pipe(
    Effect.orElseSucceed((): KimiAccountResult => ({
      auth:
        (stored.expires_at ?? Infinity) > now
          ? (previousProfile?.auth ?? subscriber)
          : { status: "unknown" },
      usageLimits: {
        ...unavailable("probeFailed"),
        ...(previousProfile?.credentialFingerprint
          ? { credentialFingerprint: previousProfile.credentialFingerprint }
          : {}),
      },
    })),
  );
});
