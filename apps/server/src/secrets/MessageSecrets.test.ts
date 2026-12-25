import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Command } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as MessageSecrets from "./MessageSecrets.ts";
import { fakeApiKey, layerMessageSecrets } from "./MessageSecrets.testkit.ts";

const projectId = ProjectId.make("project-1");
const otherProjectId = ProjectId.make("project-2");
const threadId = ThreadId.make("thread-1");
const key = fakeApiKey();
const PLACEHOLDER = /\{\{(API_KEY_[a-z2-7]{8})\}\}/;

/** A command as a client sends it, with only the fields protection reads. */
const command = (fields: Record<string, unknown>) => fields as unknown as OrchestrationV2Command;

const typed = (sent: OrchestrationV2Command) =>
  sent as unknown as { readonly text: string; readonly titleSeed?: string };

const nameIn = (text: string) =>
  PLACEHOLDER.exec(text)?.[1] ?? assert.fail(`no placeholder in ${text}`);

it.layer(layerMessageSecrets({ protect: false }))("MessageSecrets with protection off", (it) => {
  it.effect("returns a message holding a key as written and stores nothing", () =>
    Effect.gen(function* () {
      const secrets = yield* MessageSecrets.MessageSecrets;
      const store = yield* ServerSecretStore.ServerSecretStore;
      const fileSystem = yield* FileSystem.FileSystem;
      const text = `deploy with ${key}`;

      const sent = yield* secrets.protect({ text, title: text, scope: { projectId } });

      assert.deepEqual(sent, { text, title: text });
      assert.deepEqual(
        (yield* fileSystem.readDirectory(store.directory ?? assert.fail("no directory"))).filter(
          (file) => file.startsWith("message-secret-"),
        ),
        [],
      );
    }),
  );
});

it.layer(layerMessageSecrets({ protect: true, projects: { [threadId]: projectId } }))(
  "MessageSecrets with protection on",
  (it) => {
    it.effect("replaces a typed key with a placeholder its project can read back", () =>
      Effect.gen(function* () {
        const secrets = yield* MessageSecrets.MessageSecrets;

        const sent = yield* secrets.protect({
          text: `deploy with ${key} please`,
          title: undefined,
          scope: { threadId },
        });

        assert.notInclude(sent.text, key);
        assert.match(sent.text, /^deploy with \{\{API_KEY_[a-z2-7]{8}\}\} please$/);
        const name = nameIn(sent.text);
        assert.deepEqual(yield* secrets.read({ projectId, names: [name] }), [{ name, value: key }]);
      }),
    );

    it.effect("gives the same key the same placeholder each time it is sent", () =>
      Effect.gen(function* () {
        const secrets = yield* MessageSecrets.MessageSecrets;
        const send = secrets.protect({ text: key, title: undefined, scope: { projectId } });

        assert.strictEqual((yield* send).text, (yield* send).text);
      }),
    );

    it.effect("masks the key in a title the client cut from the message", () =>
      Effect.gen(function* () {
        const secrets = yield* MessageSecrets.MessageSecrets;
        const text = `deploy with ${key} please`;

        const whole = yield* secrets.protect({ text, title: text, scope: { projectId } });
        const cut = yield* secrets.protect({
          text,
          title: `${text.slice(0, 30)}…`,
          scope: { projectId },
        });

        assert.strictEqual(whole.title, whole.text);
        assert.strictEqual(cut.title, `deploy with {{${nameIn(cut.text)}}}…`);
      }),
    );

    it.effect("leaves a message without secrets as written", () =>
      Effect.gen(function* () {
        const secrets = yield* MessageSecrets.MessageSecrets;
        const text = "rename the helper in src/utils/format.ts and run the tests";

        const sent = yield* secrets.protect({ text, title: "rename", scope: { projectId } });

        assert.deepEqual(sent, { text, title: "rename" });
      }),
    );

    it.effect("does not let another project read a placeholder", () =>
      Effect.gen(function* () {
        const secrets = yield* MessageSecrets.MessageSecrets;
        const sent = yield* secrets.protect({ text: key, title: undefined, scope: { projectId } });

        const error = yield* secrets
          .read({ projectId: otherProjectId, names: [nameIn(sent.text)] })
          .pipe(Effect.flip);

        assert.strictEqual(error.reason, "unknown_secret");
        assert.notInclude(error.message, key);
      }),
    );

    it.effect("forgets a secret nobody used for thirty days", () =>
      Effect.gen(function* () {
        const secrets = yield* MessageSecrets.MessageSecrets;
        const sent = yield* secrets.protect({
          text: fakeApiKey("z"),
          title: undefined,
          scope: { projectId },
        });

        yield* TestClock.adjust("31 days");

        const error = yield* secrets
          .read({ projectId, names: [nameIn(sent.text)] })
          .pipe(Effect.flip);
        assert.strictEqual(error.reason, "unknown_secret");
      }),
    );

    it.effect("protects the text and title seed of a message a person sends", () =>
      Effect.gen(function* () {
        const text = `deploy with ${key}`;

        const sent = typed(
          yield* MessageSecrets.protectCommand(
            command({ type: "message.dispatch", threadId, text, titleSeed: text }),
          ),
        );

        assert.match(sent.text, /^deploy with \{\{API_KEY_[a-z2-7]{8}\}\}$/);
        assert.strictEqual(sent.titleSeed, sent.text);
      }),
    );

    it.effect("protects the new text of a queued message a person edits", () =>
      Effect.gen(function* () {
        const sent = typed(
          yield* MessageSecrets.protectCommand(
            command({ type: "queued-run.edit", threadId, text: key }),
          ),
        );

        assert.match(sent.text, /^\{\{API_KEY_[a-z2-7]{8}\}\}$/);
      }),
    );

    it.effect("passes on commands that carry no typed text of their own", () =>
      Effect.gen(function* () {
        const guest = command({
          type: "message.dispatch",
          threadId,
          text: key,
          guestMessageId: "guest-message-1",
        });
        const interrupt = command({ type: "run.interrupt", threadId, text: key });

        assert.strictEqual(yield* MessageSecrets.protectCommand(guest), guest);
        assert.strictEqual(yield* MessageSecrets.protectCommand(interrupt), interrupt);
      }),
    );

    it.effect("protects a new thread's first message and the title cut from it", () =>
      Effect.gen(function* () {
        const text = `deploy with ${key}`;

        const launched = yield* MessageSecrets.protectLaunch({
          projectId,
          title: text,
          initialMessage: { text },
        });

        assert.notInclude(launched.text + launched.title, key);
        assert.strictEqual(launched.title, launched.text);
      }),
    );

    it.effect("does not send a message from a thread it cannot place in a project", () =>
      Effect.gen(function* () {
        const secrets = yield* MessageSecrets.MessageSecrets;

        const error = yield* secrets
          .protect({ text: key, title: undefined, scope: { threadId: ThreadId.make("gone") } })
          .pipe(Effect.flip);

        assert.strictEqual(error.reason, "store_failed");
        assert.include(error.message, "turn off secret protection");
      }),
    );
  },
);

it.effect("sends a message as written when the setting cannot be read", () =>
  Effect.gen(function* () {
    const secrets = yield* MessageSecrets.MessageSecrets;

    const sent = yield* secrets.protect({ text: key, title: undefined, scope: { projectId } });

    assert.strictEqual(sent.text, key);
  }).pipe(
    Effect.provide(
      MessageSecrets.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ServerSettings.ServerSettingsService)({
              getSettings: Effect.fail({ _tag: "ServerSettingsError" } as never),
            }),
            Layer.mock(ThreadManagementService.ThreadManagementService)({}),
            // A store that fails every call: with protection off it must never be reached.
            Layer.mock(ServerSecretStore.ServerSecretStore)({}),
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
    ),
  ),
);
