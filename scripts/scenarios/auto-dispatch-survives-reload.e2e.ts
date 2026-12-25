import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { expect } from "e2e";
import * as Effect from "effect/Effect";

import { T3_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./t3.ts";

const replay = (model: string): ModelSelection => ({
  instanceId: ProviderInstanceId.make("devReplay"),
  model,
});

test(
  "A thread started with auto dispatch still uses it after a reload",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const origin = app.baseUrl ?? "";
    const orchestrate = (enabled: boolean, orchestrator: ReadonlyArray<ModelSelection>) =>
      runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const client = yield* rpcClient(T3_HOME, origin);
            yield* client["server.updateSettings"]({
              patch: { autoDispatchEnabled: enabled, autoDispatch: { orchestrator } },
            });
          }),
        ),
      );
    /** Whether each message the user sent asked for auto dispatch, oldest first. */
    const sentWithAutoDispatch = async () => {
      const threadId = ThreadId.make(new URL(await browser.url()).pathname.split("/").at(-1)!);
      return runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const client = yield* rpcClient(T3_HOME, origin);
            const { messages } = yield* client["orchestration.getThreadProjection"]({ threadId });
            return messages
              .filter((message) => message.role === "user" && message.createdBy === "user")
              .map((message) => message.context?.autoDispatch === true);
          }),
        ),
      );
    };
    const send = async (text: string) => {
      await browser.locator('[data-testid="composer-editor"]').fill(text);
      await browser.keyboard.press("Enter");
    };
    const picker = browser.locator('[data-chat-provider-model-picker="true"]');
    const answered = screen.getByRole("button", "Reply to this response").first();
    const sunbringerTab = screen.getByRole("button", "Sunbringer", { exact: true });

    await t3.project("demo");
    try {
      await orchestrate(true, [replay("multi-turn")]);
      await t3.open();
      await screen.getByRole("button", "New thread in demo", { exact: true }).tap();
      // Scenarios set a default model, so a new thread does not start on the orchestrator.
      await picker.tap();
      await sunbringerTab.tap();
      await screen.getByRole("option", /Multi turn/).tap();
      await send("Split this up");
      await answered.waitFor();
      await expect.poll(sentWithAutoDispatch).toEqual([true]);
      // The agent the thread runs on leaves the list, as it does when the user edits it.
      await orchestrate(true, [replay("showcase")]);

      await browser.reload();
      await answered.waitFor();
      await picker.tap();
      await sunbringerTab.waitFor();
      await app.screenshot("model-picker-after-reload");
      await expect(sunbringerTab).toHaveAttribute("aria-pressed", "true");
      await browser.keyboard.press("Escape");
      await send("Carry on");
      await expect.poll(sentWithAutoDispatch).toEqual([true, true]);
    } finally {
      await orchestrate(false, []);
    }
  },
);
