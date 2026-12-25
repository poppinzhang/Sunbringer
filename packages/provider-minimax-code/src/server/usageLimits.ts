import type {
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts/providerUsageLimits";
import {
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import * as Option from "effect/Option";
import * as Cache from "effect/Cache";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Redacted from "effect/Redacted";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import { readQuotaToken, type MiniMaxAccount } from "./auth.ts";

const number = Schema.optionalKey(Schema.NullOr(Schema.Finite));
const Row = Schema.Struct({
  model_name: Schema.optionalKey(Schema.NullOr(Schema.String)),
  end_time: number,
  weekly_end_time: number,
  current_interval_status: number,
  current_weekly_status: number,
  current_interval_total_count: number,
  current_interval_usage_count: number,
  current_interval_remaining_percent: number,
  current_weekly_remaining_percent: number,
});
const decodeRow = Schema.decodeUnknownOption(Row);
const Quota = Schema.Struct({
  base_resp: Schema.optionalKey(Schema.Struct({ status_code: Schema.Number })),
  model_remains: Schema.optionalKey(Schema.Unknown),
});

function hasMeteredQuota(status: number | null | undefined, remaining: number | null | undefined) {
  return status !== 3 && (remaining != null || status === 2);
}

function quotaWindow(
  window: Pick<
    ServerProviderUsageWindow,
    "id" | "label" | "kind" | "modelIds" | "windowDurationMins"
  >,
  status: number | null | undefined,
  remaining: number | null | undefined,
  end: number | null | undefined,
): ServerProviderUsageWindow[] {
  if (!hasMeteredQuota(status, remaining)) return [];
  const reset = end != null && end > 0 ? DateTime.make(end) : Option.none();
  return [
    {
      ...window,
      usedPercent: status === 2 ? 100 : 100 - Math.min(100, Math.max(0, remaining ?? 0)),
      ...(Option.isSome(reset) ? { resetsAt: DateTime.formatIso(reset.value) } : {}),
    },
  ];
}

function planModelIds(model: string) {
  // 0.8.4 advertises provider/model#variant and still accepts the older m:provider:model form.
  const encoded = encodeURIComponent(model) + (model.endsWith("*") ? "" : ":u");
  return [
    "default",
    ...["minimax", "minimax_api"].flatMap((provider) => [
      `${provider}/${model}`,
      `m:${provider}:${encoded}`,
    ]),
  ];
}

export function miniMaxQuotaWindows(rows: ReadonlyArray<unknown>): ServerProviderUsageWindow[] {
  const decoded = rows.flatMap((raw) => Option.toArray(decodeRow(raw)));
  // mcode shows the primary row's interval and shared weekly allowance, plus a separate video count.
  const primary = decoded.find(
    (row) =>
      !/speech|audio|image|video|music|voice/i.test(row.model_name ?? "") &&
      (hasMeteredQuota(row.current_interval_status, row.current_interval_remaining_percent) ||
        hasMeteredQuota(row.current_weekly_status, row.current_weekly_remaining_percent)),
  );
  const windows: ServerProviderUsageWindow[] = [];
  if (primary) {
    const model = primary.model_name?.trim().toWellFormed() || "*";
    windows.push(
      ...quotaWindow(
        {
          id: `session:${model}`,
          label: "5-hour",
          kind: "session",
          windowDurationMins: 300,
          modelIds: planModelIds(model),
        },
        primary.current_interval_status,
        primary.current_interval_remaining_percent,
        primary.end_time,
      ),
      ...quotaWindow(
        {
          id: "weekly",
          label: "Weekly",
          kind: "weekly",
          windowDurationMins: 10080,
          modelIds: planModelIds("*"),
        },
        primary.current_weekly_status,
        primary.current_weekly_remaining_percent,
        primary.weekly_end_time,
      ),
    );
  }
  const video = decoded.find(
    (row) => /video/i.test(row.model_name ?? "") && (row.current_interval_total_count ?? 0) > 0,
  );
  if (video) {
    // For video, mcode treats usage_count as the remaining count. It does not meter coding turns.
    const remaining =
      video.current_interval_remaining_percent ??
      (video.current_interval_usage_count != null && video.current_interval_total_count
        ? (100 * video.current_interval_usage_count) / video.current_interval_total_count
        : undefined);
    windows.push(
      ...quotaWindow(
        { id: "video", label: "Video", kind: "other", modelIds: [] },
        video.current_interval_status,
        remaining,
        video.end_time,
      ),
    );
  }
  return windows;
}

export const makeMiniMaxQuotaProbe = Effect.fn("MiniMaxCode.makeQuotaProbe")(function* (
  account: MiniMaxAccount,
  apiKey: string | undefined,
) {
  const http = yield* HttpClient.HttpClient;
  const digest = yield* Digest.Digest;
  const fs = yield* FileSystem.FileSystem;
  const global = account.namespace === "en";
  const url = apiKey
    ? `https://${global ? "api.minimax.io" : "api.minimax.cn"}/v1/token_plan/remains`
    : `https://${global ? "platform.minimax.io" : "www.minimaxi.com"}/v1/api/openplatform/coding_plan/remains?business=Agent&device_platform=mcode`;
  const cache = yield* Cache.make<Redacted.Redacted<string>, ServerProviderUsageLimits>({
    capacity: 1,
    timeToLive: "60 seconds",
    lookup: Effect.fn("MiniMaxCode.readQuota")(function* (token) {
      const checkedAt = DateTime.formatIso(yield* DateTime.now);
      const credentialFingerprint = yield* digest
        .digest(
          Digest.sha256,
          new TextEncoder().encode(`minimaxCode\0${account.namespace}\0${Redacted.value(token)}`),
        )
        .pipe(Effect.map(Hex.encode), Effect.orDie);
      const unavailable = (rejected: boolean) =>
        makeUnavailableUsageLimits({
          checkedAt,
          reason: rejected ? "unsupported" : "probeFailed",
          message: rejected
            ? apiKey
              ? "Quota is unavailable for this M Plan API key."
              : "Quota is unavailable for this sign-in. Set an M Plan API key to view remaining quota."
            : "Could not read MiniMax quota.",
        });
      const request = HttpClientRequest.get(url).pipe(
        HttpClientRequest.bearerToken(Redacted.value(token)),
        HttpClientRequest.setHeader("Accept", "application/json"),
      );
      return yield* http.execute(request).pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.flatMap(
          Effect.fnUntraced(function* (response) {
            if (response.status !== 200)
              return unavailable(response.status === 401 || response.status === 403);
            const quota = yield* response.json.pipe(
              Effect.flatMap(Schema.decodeUnknownEffect(Quota)),
            );
            if (quota.base_resp && quota.base_resp.status_code !== 0) return unavailable(true);
            if (!Array.isArray(quota.model_remains)) return unavailable(false);
            const windows = miniMaxQuotaWindows(quota.model_remains);
            return windows.length
              ? makeUsageLimits({ checkedAt, windows })
              : makeUnavailableUsageLimits({
                  checkedAt,
                  reason: "unsupported",
                  message: "This plan reports no metered MiniMax windows.",
                });
          }),
        ),
        Effect.timeout("8 seconds"),
        Effect.orElseSucceed(() => unavailable(false)),
        Effect.map((limits) => ({ ...limits, credentialFingerprint })),
      );
    }),
  });
  return Effect.gen(function* () {
    if (apiKey) return yield* Cache.get(cache, Redacted.make(apiKey));
    const credential = yield* readQuotaToken(account).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
    );
    if (credential?.status === "available")
      return yield* Cache.get(cache, Redacted.make(credential.token));
    return makeUnavailableUsageLimits({
      checkedAt: DateTime.formatIso(yield* DateTime.now),
      reason: "unsupported",
      message:
        credential?.status === "expired"
          ? "The MiniMax access token has expired. Retry after mcode renews your sign-in."
          : "Sign in or set an M Plan API key to view MiniMax quota.",
    });
  });
});
