import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as Request from "effect/http/HttpClientRequest";
import * as Response_ from "effect/http/HttpClientResponse";
import {
  probeGlmZcodeQuota,
  probeGlmZcodeResetCredits,
  consumeGlmZcodeResetCredit,
  parseGlmZcodeQuotaFailure,
  glmZcodeUsageLimitResetAt,
} from "./usageLimits.ts";
const mockHttp = (respond: (req: Request.HttpClientRequest) => Response) =>
  HttpClient.make((req) => Effect.sync(() => Response_.fromWeb(req, respond(req))));

it.effect.each(["zai", "bigmodel"] as const)(
  "maps shuffled %s quota windows and the plan label",
  (family) =>
    Effect.gen(function* () {
      const x = yield* probeGlmZcodeQuota({ family, patOrApiKey: "quota-token" });
      assert.equal(x.status, "authenticated");
      assert.equal(x.planLabel, "GLM Coding Max");
      assert.deepEqual(
        x.usageLimits.windows.map((w) => [w.id, w.usedPercent, w.windowDurationMins, w.resetsAt]),
        [
          ["five_hour", 100, 300, "1970-01-01T00:00:01.000Z"],
          ["seven_day", 0, 10080, undefined],
          ["monthly_mcp", 42, undefined, undefined],
        ],
      );
    }).pipe(
      Effect.provideService(
        HttpClient.HttpClient,
        mockHttp((req) => {
          assert.equal(req.method, "GET");
          assert.equal(req.headers.authorization, "quota-token");
          assert.equal(
            req.url,
            (family === "zai" ? "https://api.z.ai" : "https://bigmodel.cn") +
              "/api/monitor/usage/quota/limit",
          );
          return Response.json({
            code: 200,
            data: {
              level: "max",
              limits: [
                { type: "TIME_LIMIT", unit: 5, number: 1, percentage: 42 },
                { type: "CREDIT_LIMIT", unit: 6, number: 2, percentage: -5 },
                { type: "OTHER", unit: 6, number: 1, percentage: 33 },
                { type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: 112, nextResetTime: 1000 },
                { type: "TIME_LIMIT", unit: 5, number: 1 },
                { type: "TOKENS_LIMIT", unit: 3, number: 2, percentage: 20 },
              ],
            },
          });
        }),
      ),
    ),
);
it.effect.each([
  [200, { code: 1000 }, "unauthenticated", "unsupported"],
  [403, {}, "unauthenticated", "unsupported"],
  [200, { success: false, msg: "不存在Coding Plan" }, "unavailable", "unsupported"],
  [400, { msg: "没有资格" }, "unavailable", "unsupported"],
  [503, { code: 0, data: { limits: [] } }, "unavailable", "probeFailed"],
  [200, { code: 500, data: { limits: [] } }, "unavailable", "probeFailed"],
  [200, { success: false, data: { limits: [] } }, "unavailable", "probeFailed"],
  [200, { code: 0 }, "unavailable", "probeFailed"],
] as const)("classifies quota HTTP %s and envelope %j", ([http, body, status, reason]) =>
  Effect.gen(function* () {
    const r = yield* probeGlmZcodeQuota({ family: "zai", patOrApiKey: "key" });
    assert.equal(r.status, status);
    assert.equal(r.usageLimits.unavailable?.reason, reason);
  }).pipe(
    Effect.provideService(
      HttpClient.HttpClient,
      mockHttp(() => Response.json(body, { status: http })),
    ),
  ),
);
const reset = { zcodeJwtToken: "product", businessToken: "business" };
it.effect(
  "reports reset options, pins the earliest expiring credit, and sends idempotent redemption",
  () =>
    Effect.gen(function* () {
      const r = yield* probeGlmZcodeResetCredits(reset);
      assert.equal(r?.availableCount, 3);
      assert.equal(r?.nextCreditId, "seven_day");
      assert.equal(r?.nextExpiresAt, "1970-01-01T00:00:01.000Z");
      assert.deepEqual(
        r?.options?.map((o) => [o.creditId, o.availableCount]),
        [
          ["five_hour", 2],
          ["seven_day", 1],
        ],
      );
      assert.equal(
        yield* consumeGlmZcodeResetCredit({
          ...reset,
          creditId: "seven_day",
          idempotencyKey: "action",
        }),
        "reset",
      );
      assert.equal(
        (yield* Effect.flip(
          consumeGlmZcodeResetCredit({ ...reset, creditId: "bogus", idempotencyKey: "action" }),
        )).reason,
        "invalid",
      );
    }).pipe(
      Effect.provideService(
        HttpClient.HttpClient,
        mockHttp((req) => {
          assert.equal(req.headers.authorization, "Bearer product");
          assert.equal(req.headers["x-bigmodel-authorization"], "business");
          assert.equal(req.headers["bigmodel-target-type"], "PERSONAL");
          if (req.method === "GET")
            return Response.json({
              code: 0,
              data: {
                available_five_hour_resets: [{ expire_at: 2000 }, { expire_at: 3000 }],
                available_week_resets: [{ expire_at: 1000 }],
                latest_five_hour_reset_history: null,
                latest_week_reset_history: null,
                has_unread_history: false,
              },
            });
          assert.equal(req.url, "https://zcode.z.ai/api/v1/coding-plan/reset/use");
          assert.deepEqual(
            req.body._tag === "Uint8Array" && JSON.parse(new TextDecoder().decode(req.body.body)),
            { idempotency_key: "action", reset_type: "WEEK" },
          );
          return Response.json({ code: 0, data: { used: true } });
        }),
      ),
    ),
);
it.effect.each([
  { code: 1 },
  { code: 0, data: {} },
  { code: 0, data: { available_five_hour_resets: [], available_week_resets: [] } },
])("silently omits invalid reset status %j", (body) =>
  probeGlmZcodeResetCredits(reset).pipe(
    Effect.tap((r) => Effect.sync(() => assert.isUndefined(r))),
    Effect.provideService(
      HttpClient.HttpClient,
      mockHttp(() => Response.json(body)),
    ),
  ),
);
it("classifies terminal turn errors and excludes monthly tool limits from model resets", () => {
  const session = "2030-01-01T04:00:00.000Z";
  const weekly = "2030-01-02T04:00:00.000Z";
  const limits = {
    checkedAt: session,
    windows: [
      { id: "five_hour", kind: "session", label: "Session", usedPercent: 100, resetsAt: session },
      { id: "seven_day", kind: "weekly", label: "Weekly", usedPercent: 100, resetsAt: weekly },
      {
        id: "monthly_mcp",
        kind: "monthly",
        label: "Monthly",
        usedPercent: 100,
        resetsAt: "2030-02-01T00:00:00.000Z",
      },
    ],
  } as const;
  assert.equal(glmZcodeUsageLimitResetAt(limits, 0), weekly);
  assert.isUndefined(glmZcodeUsageLimitResetAt(limits, Date.parse(weekly)));
  const parse = (code: string, message = "") =>
    parseGlmZcodeQuotaFailure({
      code: "model_request_failed",
      providerErrorCode: code,
      cachedLimits: limits,
      nowMs: 0,
      message,
    });
  assert.equal(parse("1308", "reset 2030-01-03 12:00:00").resetAt, "2030-01-03T04:00:00.000Z");
  assert.equal(parse("1308").resetAt, session);
  assert.equal(parse("1310").resetAt, weekly);
  for (const code of [
    "1304",
    "1313",
    "1316",
    "1317",
    "1318",
    "1319",
    "1320",
    "1321",
    "2056",
    "20097",
    "insufficient_quota",
  ])
    assert.isTrue(parse(code).quotaExhausted);
  for (const [code, kind] of [
    ["1309", "plan_expired"],
    ["1311", "plan_access_denied"],
    ["1113", "insufficient_balance"],
    ["1261", "context_exceeded"],
    ["401", "auth_failed"],
  ]) {
    assert.equal(parse(code!).kind, kind);
    assert.isFalse(parse(code!).isUsageLimit);
  }
});
