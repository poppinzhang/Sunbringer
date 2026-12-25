// Secrets a person typed into a message are stored here and leave a placeholder in the text, so
// transcripts, projections, clients and model context never hold the value.
// `run_with_secrets` is the only reader.
import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Command } from "@t3tools/contracts/orchestrationV2";
import { detectSecrets, type SecretKind } from "@t3tools/shared/secretDetection";
import { isSecretName, secretName, secretPlaceholder } from "@t3tools/shared/secretPlaceholders";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Mac from "effect/crypto/Mac";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import type { OrchestratorV2Error } from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as Settings from "../serverSettings.ts";

const STORE_PREFIX = "message-secret-";
const STORE_NAME_PATTERN = /^(message-secret-[0-9a-f]{32})\.bin$/;
/** A secret no message or command has used for this long is forgotten. */
const UNUSED_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** A use refreshes the stored time at most this often, so reads rarely write. */
const TOUCH_AFTER_MS = 24 * 60 * 60 * 1000;
const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

const StoredSecret = Schema.fromJsonString(
  Schema.Struct({ projectId: Schema.String, value: Schema.String, usedAt: Schema.Number }),
);
const encodeStored = Schema.encodeEffect(StoredSecret);
const decodeStored = Schema.decodeUnknownOption(StoredSecret);

export class MessageSecretError extends Schema.TaggedError<MessageSecretError>()(
  "MessageSecretError",
  {
    reason: Schema.Literals(["store_failed", "read_failed", "unknown_secret"]),
    secretName: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.reason === "unknown_secret"
      ? `No stored secret is named ${this.secretName}. It may belong to another project, or it was forgotten after 30 days without use. Ask the user to send it again.`
      : this.reason === "read_failed"
        ? "Sunbringer could not read its stored secrets."
        : "Sunbringer could not store the secrets in this message, so it was not sent. Retry, or turn off secret protection in Settings to send it as written.";
  }
}

export interface MessageSecretValue {
  readonly name: string;
  readonly value: string;
}

export class MessageSecrets extends Context.Service<
  MessageSecrets,
  {
    /**
     * `text` with each secret in it stored and replaced by its placeholder, and the same secrets
     * replaced in `title`, a short line a client cut from `text`. Both are returned as written
     * while the setting is off.
     */
    readonly protect: <Title extends string | undefined>(input: {
      readonly text: string;
      readonly title: Title;
      readonly scope: { readonly projectId: ProjectId } | { readonly threadId: ThreadId };
    }) => Effect.Effect<{ readonly text: string; readonly title: Title }, MessageSecretError>;
    /** The values of secrets `projectId`'s messages stored, by name. */
    readonly read: (input: {
      readonly projectId: ProjectId;
      readonly names: ReadonlyArray<string>;
    }) => Effect.Effect<ReadonlyArray<MessageSecretValue>, MessageSecretError>;
  }
>()("t3/secrets/MessageSecrets") {}

/** `title` without `value`, whole or as the cut-off start of it that a truncated title ends with. */
function maskInTitle(title: string, value: string, placeholder: string) {
  let masked = title;
  for (const form of new Set([value, value.trim().replace(/\s+/gu, " ")])) {
    masked = masked.replaceAll(form, placeholder);
    const body = masked.replace(/(?:…|\.{3})$/u, "");
    for (let length = Math.min(form.length - 1, body.length); length >= 4; length -= 1) {
      if (!body.endsWith(form.slice(0, length))) continue;
      masked = body.slice(0, body.length - length) + placeholder + masked.slice(body.length);
      break;
    }
  }
  return masked;
}

/** Five bytes as eight base32 characters. */
const base32Tag = (bytes: Uint8Array) => {
  let bits = 0n;
  for (const byte of bytes.subarray(0, 5)) bits = (bits << 8n) | BigInt(byte);
  let tag = "";
  for (let shift = 35n; shift >= 0n; shift -= 5n) tag += BASE32[Number((bits >> shift) & 31n)];
  return tag;
};

type ProjectLookup = (
  threadId: ThreadId,
) => Effect.Effect<ProjectId | undefined, OrchestratorV2Error>;

export const make = Effect.fn("MessageSecrets.make")(function* (lookupProject: ProjectLookup) {
  const store = yield* ServerSecretStore.ServerSecretStore;
  const settings = yield* Settings.ServerSettingsService;
  const fileSystem = yield* FileSystem.FileSystem;
  const mac = yield* Mac.Mac;
  const storeFailed = (cause: unknown) => new MessageSecretError({ reason: "store_failed", cause });
  // The key is read on use, never at startup, so a broken store cannot stop a server that has
  // this protection off.
  const sign = (text: string) =>
    store.getOrCreateRandom("message-secret-salt", 32).pipe(
      Effect.flatMap((salt) => Mac.key(Mac.hmacSha256, salt)),
      Effect.flatMap((key) => mac.sign(key, new TextEncoder().encode(text))),
      Effect.mapError(storeFailed),
    );

  // Keyed by project, so a placeholder copied into another project's thread names nothing there.
  const storeNameFor = (projectId: ProjectId, name: string) =>
    sign(`${projectId}\u0000${name}`).pipe(
      Effect.map((tag) => `${STORE_PREFIX}${Hex.encode(tag).slice(0, 32)}`),
    );

  const write = (storeName: string, projectId: ProjectId, value: string, usedAt: number) =>
    encodeStored({ projectId, value, usedAt }).pipe(
      Effect.orDie,
      Effect.flatMap((encoded) => store.set(storeName, new TextEncoder().encode(encoded))),
    );

  const readStored = (storeName: string) =>
    store
      .get(storeName)
      .pipe(Effect.map(Option.flatMap((bytes) => decodeStored(new TextDecoder().decode(bytes)))));

  const save = Effect.fn("MessageSecrets.save")(function* (
    projectId: ProjectId,
    kind: SecretKind,
    value: string,
  ) {
    // The same value in the same project always gets the same placeholder.
    const name = secretName(
      kind,
      base32Tag(yield* sign(`${projectId}\u0000${kind}\u0000${value}`)),
    );
    const storeName = yield* storeNameFor(projectId, name);
    const existing = yield* readStored(storeName).pipe(Effect.mapError(storeFailed));
    // Two values sharing a name would run a command with the wrong credential.
    if (Option.isSome(existing) && existing.value.value !== value) {
      return yield* storeFailed("placeholder collision");
    }
    yield* write(storeName, projectId, value, yield* Clock.currentTimeMillis).pipe(
      Effect.mapError(storeFailed),
    );
    return name;
  });

  const protect: MessageSecrets["Service"]["protect"] = Effect.fn("MessageSecrets.protect")(
    function* ({ text, title, scope }) {
      // Off must cost nothing and never fail a send, so nothing below runs.
      const enabled = yield* settings.getSettings.pipe(
        Effect.map((current) => current.protectMessageSecrets),
        Effect.catch((error) =>
          Effect.logWarning("Could not read the secret protection setting", {
            errorTag: error._tag,
          }).pipe(Effect.as(false)),
        ),
      );
      if (!enabled) return { text, title };
      const found = detectSecrets(text);
      if (found.length === 0) return { text, title };
      yield* Effect.annotateCurrentSpan({ "message_secrets.found": found.length });
      const projectId =
        "projectId" in scope
          ? scope.projectId
          : yield* lookupProject(scope.threadId).pipe(Effect.mapError(storeFailed));
      if (projectId === undefined) return yield* storeFailed("thread not found");
      let protectedText = "";
      let protectedTitle: string | undefined = title;
      let cursor = 0;
      for (const secret of found) {
        const value = text.slice(secret.start, secret.end);
        const placeholder = secretPlaceholder(yield* save(projectId, secret.kind, value));
        protectedText += text.slice(cursor, secret.start) + placeholder;
        protectedTitle = protectedTitle && maskInTitle(protectedTitle, value, placeholder);
        cursor = secret.end;
      }
      return { text: protectedText + text.slice(cursor), title: protectedTitle as typeof title };
    },
  );

  const read: MessageSecrets["Service"]["read"] = Effect.fn("MessageSecrets.read")(function* ({
    projectId,
    names,
  }) {
    const now = yield* Clock.currentTimeMillis;
    const readFailed = (error: MessageSecretError) =>
      error.reason === "store_failed"
        ? new MessageSecretError({ reason: "read_failed", cause: error.cause })
        : error;
    return yield* Effect.forEach(names, (name) =>
      Effect.gen(function* () {
        const unknown = new MessageSecretError({ reason: "unknown_secret", secretName: name });
        if (!isSecretName(name)) return yield* unknown;
        const storeName = yield* storeNameFor(projectId, name);
        const stored = yield* readStored(storeName).pipe(Effect.mapError(storeFailed));
        if (Option.isNone(stored) || stored.value.projectId !== projectId) return yield* unknown;
        // The sweep runs hourly; a secret past its time is gone whether or not it has run.
        if (now - stored.value.usedAt > UNUSED_TTL_MS) return yield* unknown;
        if (now - stored.value.usedAt > TOUCH_AFTER_MS) {
          yield* write(storeName, projectId, stored.value.value, now).pipe(Effect.ignore);
        }
        return { name, value: stored.value.value } satisfies MessageSecretValue;
      }).pipe(Effect.mapError(readFailed)),
    );
  });

  const sweepUnused = Effect.gen(function* () {
    if (store.directory === undefined) return;
    const now = yield* Clock.currentTimeMillis;
    let removed = 0;
    for (const file of yield* fileSystem.readDirectory(store.directory)) {
      const storeName = STORE_NAME_PATTERN.exec(file)?.[1];
      if (storeName === undefined) continue;
      const stored = yield* readStored(storeName).pipe(Effect.orElseSucceed(Option.none));
      if (Option.isSome(stored) && now - stored.value.usedAt <= UNUSED_TTL_MS) continue;
      yield* store.remove(storeName);
      removed += 1;
    }
    yield* Effect.annotateCurrentSpan({ "message_secrets.unused_removed": removed });
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not sweep unused message secrets", cause),
    ),
    Effect.withSpan("MessageSecrets.sweepUnused"),
  );
  yield* sweepUnused;
  yield* sweepUnused.pipe(
    Effect.delay("1 hour"),
    Effect.repeat(Schedule.spaced("1 hour")),
    Effect.forkScoped,
  );

  return MessageSecrets.of({ protect, read });
});

export const layer = Layer.effect(
  MessageSecrets,
  ThreadManagementService.ThreadManagementService.pipe(
    Effect.flatMap((threads) =>
      make((threadId) =>
        threads.getThreadShell(threadId).pipe(Effect.map((shell) => shell?.projectId)),
      ),
    ),
  ),
);

/** For tests of code that sends messages: protection off, and no secret stored. */
export const layerOff = Layer.succeed(
  MessageSecrets,
  MessageSecrets.of({
    protect: Effect.fn("MessageSecrets.protect")(({ text, title }) =>
      Effect.succeed({ text, title }),
    ),
    read: Effect.fn("MessageSecrets.read")(({ names }) =>
      Effect.fail(new MessageSecretError({ reason: "unknown_secret", secretName: names[0] })),
    ),
  }),
);

/**
 * A person's message or queued edit with the secrets they typed stored. A guest's message is
 * sent from the server's copy of it, so its command carries no text of its own to protect.
 */
export const protectCommand = Effect.fn("MessageSecrets.protectCommand")(function* (
  command: OrchestrationV2Command,
) {
  if (command.type === "queued-run.edit") {
    const { text } = yield* (yield* MessageSecrets).protect({
      text: command.text,
      title: undefined,
      scope: { threadId: command.threadId },
    });
    return { ...command, text };
  }
  if (command.type !== "message.dispatch" || command.guestMessageId !== undefined) return command;
  const { text, title } = yield* (yield* MessageSecrets).protect({
    text: command.text,
    title: command.titleSeed,
    scope: { threadId: command.threadId },
  });
  return { ...command, text, ...(title === undefined ? {} : { titleSeed: title }) };
});

/** A new thread's title and first message with the secrets a person typed stored. */
export const protectLaunch = Effect.fn("MessageSecrets.protectLaunch")(function* <
  Title extends string,
>(input: {
  readonly projectId: ProjectId;
  readonly title: Title;
  readonly initialMessage?: { readonly text: string } | undefined;
}) {
  return yield* (yield* MessageSecrets).protect({
    text: input.initialMessage?.text ?? "",
    title: input.title,
    scope: { projectId: input.projectId },
  });
});
