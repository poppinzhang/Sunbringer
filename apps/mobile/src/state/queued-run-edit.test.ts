import { describe, expect, it, vi } from "vite-plus/test";
import * as Atom from "effect/reactivity/Atom";
import { MessageId, RunId, EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ChatAttachmentId, type ChatAttachment } from "@t3tools/contracts/chatAttachment";
import {
  ComposerContextId,
  type ComposerContextRecord,
  type OrchestrationMessageContext,
} from "@t3tools/contracts/composerContext";
import {
  formatComposerContextReference,
  ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
  restoreAttachmentOnlyBootstrapPrompt,
} from "@t3tools/shared/composerContextReferences";
import { appAtomRegistry } from "./atom-registry";
import { startComposerDraftOperation } from "./composerDraftOperations";
import {
  beginQueuedRunEdit,
  getQueuedRunEdit,
  queuedEditDraftKey,
  resolveQueuedEditPayload,
  type QueuedRunEdit,
  activeComposerDraftKey,
  startQueuedRunEditSave,
  removeQueuedRunEditAttachment,
} from "./queued-run-edit";
import { threadComposerErrorsAtom } from "./thread-composer-error";
import {
  flushComposerDrafts,
  getComposerDraftSnapshot,
  setComposerDraftText,
  waitForComposerDraftsLoaded,
} from "./use-composer-drafts";
import { mSource } from "gt-react-native";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { selectThreadModel } from "./thread-model-selection";
import { scopedThreadKey } from "../lib/scopedEntities";

vi.mock("../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("./session", () => ({ readEnvironmentScope: () => false }));
vi.mock("./threads", () => ({
  environmentThreadShells: { threadShellAtom: () => Atom.make(null) },
  threadEnvironment: { setModelSelection: {} },
}));

vi.mock("expo-file-system", () => ({
  Directory: class {
    create() {}
  },
  File: class {
    exists = false;
    create() {}
    write() {}
    moveSync() {}
  },
  Paths: { document: { uri: "file:///documents" } },
}));

const image = (id: string): ChatAttachment => ({
  type: "image",
  id: ChatAttachmentId.make(id),
  name: `${id}.png`,
  mimeType: "image/png",
  sizeBytes: 10,
});

const file = (id: string): ChatAttachment => ({
  type: "file",
  id: ChatAttachmentId.make(id),
  name: `${id}.txt`,
  mimeType: "text/plain",
  sizeBytes: 10,
});

function edit(attachments: ReadonlyArray<ChatAttachment>): QueuedRunEdit {
  return {
    runId: RunId.make("run-1"),
    messageId: MessageId.make("message-1"),
    originalText: "original",
    existingAttachments: attachments,
  };
}

function record(attachment: ChatAttachment, index: number): ComposerContextRecord {
  const binding = {
    version: 1,
    contextId: ComposerContextId.make(`ctx-${index}`),
    label: attachment.name,
    attachmentId: attachment.id,
    name: attachment.name,
    mimeType: attachment.mimeType,
    sizeBytes: attachment.sizeBytes,
  } as const;
  return attachment.type === "image" ? { ...binding, kind: "image" } : { ...binding, kind: "file" };
}

function context(attachmentIds: ReadonlyArray<string>): OrchestrationMessageContext {
  return { version: 1, records: attachmentIds.map((id, index) => record(image(id), index)) };
}

describe("resolveQueuedEditPayload", () => {
  it("resends the kept server attachments ahead of the newly uploaded ones", () => {
    const payload = resolveQueuedEditPayload({
      edit: edit([image("kept")]),
      draftContext: undefined,
      draftAttachments: [{ id: "draft-1" }],
      uploaded: [image("uploaded")],
    });

    expect(payload.attachments.map((attachment) => attachment.id)).toEqual(["kept", "uploaded"]);
  });

  it("rebinds context records from the draft's ids to the uploaded ones", () => {
    const payload = resolveQueuedEditPayload({
      edit: edit([]),
      draftContext: context(["draft-1"]),
      draftAttachments: [{ id: "draft-1" }],
      uploaded: [image("uploaded")],
    });

    expect(payload.context?.records).toEqual([
      expect.objectContaining({ attachmentId: "uploaded" }),
    ]);
  });

  it("drops the record of an attachment the user removed", () => {
    const payload = resolveQueuedEditPayload({
      edit: edit([image("kept")]),
      draftContext: context(["kept", "gone"]),
      draftAttachments: [],
      uploaded: [],
    });

    expect(payload.attachments.map((attachment) => attachment.id)).toEqual(["kept"]);
    expect(payload.context?.records).toEqual([expect.objectContaining({ attachmentId: "kept" })]);
  });

  it("drops a server file whose chip left the text, and keeps an image as a draft does", () => {
    const attachments = [file("gone"), file("kept"), image("photo"), file("unchipped")];
    const records = attachments.map(record);
    const [gone, kept, photo] = records;
    const payload = resolveQueuedEditPayload({
      edit: {
        ...edit(attachments),
        originalText: [gone!, kept!, photo!].map(formatComposerContextReference).join(" "),
        context: { version: 1, records },
      },
      draftContext: { version: 1, records: [kept!] },
      draftAttachments: [],
      uploaded: [],
    });

    expect(payload.attachments.map((attachment) => attachment.id)).toEqual([
      "kept",
      "photo",
      "unchipped",
    ]);
  });

  it("keeps the message's auto dispatch unless a model was picked in the edit", () => {
    const agent = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
    const flag = { version: 1, records: [], autoDispatch: true } as const;
    const payload = (
      context: OrchestrationMessageContext | undefined,
      autoDispatchPick: ModelSelection | null | undefined,
      draftContext?: OrchestrationMessageContext,
    ) =>
      resolveQueuedEditPayload({
        edit: { ...edit([image("kept")]), context },
        draftContext,
        draftAttachments: [],
        uploaded: [],
        autoDispatchPick,
      }).context;

    // The server keeps the old context, flag included, when none is sent.
    expect(payload(flag, undefined)).toBeUndefined();
    expect(payload(flag, undefined, context(["kept"]))).toMatchObject({ autoDispatch: true });
    expect(payload(flag, null)).toEqual({ version: 1, records: [] });
    expect(payload(undefined, agent)).toEqual(flag);
    expect(payload(undefined, null)).toBeUndefined();
  });

  it("sends an empty context when the user removed the message's only record", () => {
    const notes: ChatAttachment = { ...image("notes"), type: "file", mimeType: "text/plain" };
    const chip = record(notes, 0);
    const originalText = `Summarize ${formatComposerContextReference(chip)}`;
    const payload = resolveQueuedEditPayload({
      edit: { ...edit([notes]), originalText, context: { version: 1, records: [chip] } },
      draftContext: undefined,
      draftAttachments: [],
      uploaded: [],
    });

    expect(payload.attachments).toEqual([]);
    expect(payload.context).toEqual({ version: 1, records: [] });
  });
});

describe("beginQueuedRunEdit", () => {
  it.each(["", "Ultrathink:\n"])(
    "opens attachment-only edits without the placeholder and treats them as untouched (%j)",
    (prefix) => {
      const threadKey = `env-exit:attachment-only-${prefix.length}`;
      const original = {
        ...edit([image("kept")]),
        originalText: prefix + ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
      };
      const runs = Atom.make<ReadonlyArray<{ readonly id: RunId; readonly status: string }> | null>(
        [{ id: original.runId, status: "queued" }],
      );
      beginQueuedRunEdit(threadKey, original, runs);
      const draft = getComposerDraftSnapshot(queuedEditDraftKey(threadKey, original.runId));
      expect(draft.text).toBe(prefix.trimEnd());
      expect(
        restoreAttachmentOnlyBootstrapPrompt(draft.text, original.existingAttachments.length > 0),
      ).toBe(original.originalText);
      expect(getQueuedRunEdit(threadKey)).toEqual({ ...original, originalText: prefix.trimEnd() });
      appAtomRegistry.set(runs, [{ id: original.runId, status: "running" }]);
      expect(getQueuedRunEdit(threadKey)).toBeNull();
      expect(appAtomRegistry.get(threadComposerErrorsAtom)[threadKey]?.message).toBeUndefined();
    },
  );

  it("silently drops an untouched edit when its run starts", () => {
    const threadKey = "env-exit:thread-untouched";
    const runId = RunId.make("run-1");
    const runs = Atom.make<ReadonlyArray<{ readonly id: RunId; readonly status: string }> | null>([
      { id: runId, status: "queued" },
    ]);
    beginQueuedRunEdit(threadKey, edit([]), runs);

    appAtomRegistry.set(runs, [{ id: runId, status: "running" }]);

    expect(getQueuedRunEdit(threadKey)).toBeNull();
    expect(getComposerDraftSnapshot(threadKey).text).toBe("");
    expect(getComposerDraftSnapshot(queuedEditDraftKey(threadKey, runId)).text).toBe("");
    expect(appAtomRegistry.get(threadComposerErrorsAtom)[threadKey]?.message).toBeUndefined();
  });

  it.each(["polish it $ui-taste", "ask model:codex/gpt-5"])(
    "keeps a trailing chip and treats the edit as untouched (%j)",
    (sentText) => {
      const threadKey = `env-exit:thread-trailing-${sentText}`;
      const runId = RunId.make("run-1");
      const runs = Atom.make<ReadonlyArray<{ readonly id: RunId; readonly status: string }> | null>(
        [{ id: runId, status: "queued" }],
      );
      beginQueuedRunEdit(threadKey, { ...edit([]), originalText: sentText }, runs);

      expect(getComposerDraftSnapshot(queuedEditDraftKey(threadKey, runId)).text).toBe(
        `${sentText} `,
      );
      appAtomRegistry.set(runs, [{ id: runId, status: "running" }]);
      expect(getComposerDraftSnapshot(threadKey).text).toBe("");
      expect(appAtomRegistry.get(threadComposerErrorsAtom)[threadKey]?.message).toBeUndefined();
    },
  );

  it("recovers text after a server attachment was removed", async () => {
    await waitForComposerDraftsLoaded();
    const threadKey = "env-exit:thread-removed-recover";
    const runId = RunId.make("run-1");
    const runs = Atom.make<ReadonlyArray<{ readonly id: RunId; readonly status: string }> | null>([
      { id: runId, status: "queued" },
    ]);
    beginQueuedRunEdit(threadKey, edit([image("removed")]), runs);
    removeQueuedRunEditAttachment(threadKey, "removed");

    appAtomRegistry.set(runs, [{ id: runId, status: "running" }]);
    await flushComposerDrafts();

    expect(getQueuedRunEdit(threadKey)).toBeNull();
    expect(getComposerDraftSnapshot(threadKey).text).toBe("original");
    expect(getComposerDraftSnapshot(queuedEditDraftKey(threadKey, runId)).text).toBe("");
    expect(appAtomRegistry.get(threadComposerErrorsAtom)[threadKey]?.message).toBe(
      "That message already started. Your edit is back in the composer.",
    );
  });

  it("recovers changed text into an empty thread draft", async () => {
    await waitForComposerDraftsLoaded();
    const threadKey = "env-exit:thread-changed-recover";
    const runId = RunId.make("run-1");
    const runs = Atom.make<ReadonlyArray<{ readonly id: RunId; readonly status: string }> | null>([
      { id: runId, status: "queued" },
    ]);
    beginQueuedRunEdit(threadKey, edit([]), runs);
    setComposerDraftText(queuedEditDraftKey(threadKey, runId), "revised");

    appAtomRegistry.set(runs, [{ id: runId, status: "running" }]);
    await flushComposerDrafts();

    expect(getQueuedRunEdit(threadKey)).toBeNull();
    expect(getComposerDraftSnapshot(threadKey).text).toBe("revised");
    expect(getComposerDraftSnapshot(queuedEditDraftKey(threadKey, runId)).text).toBe("");
    expect(appAtomRegistry.get(threadComposerErrorsAtom)[threadKey]?.message).toBe(
      "That message already started. Your edit is back in the composer.",
    );
  });

  it("recovers an edit without chips for the started message's own attachments", async () => {
    await waitForComposerDraftsLoaded();
    const threadKey = "env-exit:thread-recover-chips";
    const runId = RunId.make("run-1");
    const runs = Atom.make<ReadonlyArray<{ readonly id: RunId; readonly status: string }> | null>([
      { id: runId, status: "queued" },
    ]);
    const withChip = context(["kept"]);
    const chip = formatComposerContextReference(withChip.records[0]!);
    beginQueuedRunEdit(
      threadKey,
      { ...edit([image("kept")]), originalText: `look ${chip}`, context: withChip },
      runs,
    );
    setComposerDraftText(queuedEditDraftKey(threadKey, runId), `look closer ${chip}`);

    appAtomRegistry.set(runs, [{ id: runId, status: "running" }]);
    await flushComposerDrafts();

    const recovered = getComposerDraftSnapshot(threadKey);
    expect(recovered.text).toContain("look closer");
    expect(recovered.text).not.toContain(chip);
    expect(recovered.context).toBeUndefined();
  });

  it("keeps an edit whose only change is an image still importing, and the image follows", async () => {
    await waitForComposerDraftsLoaded();
    const threadKey = "env-exit:thread-importing";
    const runId = RunId.make("run-1");
    const runs = Atom.make<ReadonlyArray<{ readonly id: RunId; readonly status: string }> | null>([
      { id: runId, status: "queued" },
    ]);
    beginQueuedRunEdit(threadKey, edit([]), runs);
    const paste = startComposerDraftOperation(queuedEditDraftKey(threadKey, runId));
    paste.startAttachmentImport();

    appAtomRegistry.set(runs, [{ id: runId, status: "running" }]);
    await flushComposerDrafts();

    expect(getComposerDraftSnapshot(threadKey).text).toBe("original");
    expect(paste.signal.aborted).toBe(false);
    expect(paste.draftKey()).toBe(threadKey);
    paste.finish();
  });

  it("ends a changed edit when its run starts, without the thread's composer mounted", () => {
    const threadKey = "env-exit:thread-exit";
    const runId = RunId.make("run-1");
    const runs = Atom.make<ReadonlyArray<{ readonly id: RunId; readonly status: string }> | null>([
      { id: runId, status: "queued" },
    ]);
    setComposerDraftText(threadKey, "other work");
    beginQueuedRunEdit(threadKey, edit([]), runs);
    setComposerDraftText(queuedEditDraftKey(threadKey, runId), "changed");

    appAtomRegistry.set(runs, [{ id: runId, status: "running" }]);

    expect(getQueuedRunEdit(threadKey)).toBeNull();
    expect(getComposerDraftSnapshot(threadKey).text).toBe("other work");
    expect(appAtomRegistry.get(threadComposerErrorsAtom)[threadKey]?.message).toBe(
      "That message already started, so the edit was discarded.",
    );
  });

  it("reports a cleared edit as discarded when the run starts", () => {
    const threadKey = "env-exit:thread-cleared";
    const runId = RunId.make("run-1");
    const runs = Atom.make<ReadonlyArray<{ readonly id: RunId; readonly status: string }> | null>([
      { id: runId, status: "queued" },
    ]);
    beginQueuedRunEdit(threadKey, edit([]), runs);
    setComposerDraftText(queuedEditDraftKey(threadKey, runId), "");

    appAtomRegistry.set(runs, [{ id: runId, status: "running" }]);

    expect(getQueuedRunEdit(threadKey)).toBeNull();
    expect(getComposerDraftSnapshot(threadKey).text).toBe("");
    expect(appAtomRegistry.get(threadComposerErrorsAtom)[threadKey]?.message).toBe(
      "That message already started, so the edit was discarded.",
    );
  });

  it("removes a server attachment's chip from the edit text along with its thumbnail", () => {
    const threadKey = "env-exit:thread-removed-chip";
    const runId = RunId.make("run-1");
    const runs = Atom.make<ReadonlyArray<{ readonly id: RunId; readonly status: string }> | null>([
      { id: runId, status: "queued" },
    ]);
    const withChips = context(["kept", "gone"]);
    const [keptRecord, goneRecord] = withChips.records;
    const originalText = `look ${formatComposerContextReference(keptRecord!)} and ${formatComposerContextReference(goneRecord!)}`;
    beginQueuedRunEdit(
      threadKey,
      { ...edit([image("kept"), image("gone")]), originalText, context: withChips },
      runs,
    );

    removeQueuedRunEditAttachment(threadKey, "gone");

    const draft = getComposerDraftSnapshot(queuedEditDraftKey(threadKey, runId));
    expect(draft.text).toContain(formatComposerContextReference(keptRecord!));
    expect(draft.text).not.toContain(formatComposerContextReference(goneRecord!));
    expect(draft.context?.records.map((record) => record.contextId)).toEqual([
      keptRecord!.contextId,
    ]);
  });

  it("treats a removed server attachment as a change when the run starts", () => {
    const threadKey = "env-exit:thread-removed";
    const runId = RunId.make("run-1");
    const runs = Atom.make<ReadonlyArray<{ readonly id: RunId; readonly status: string }> | null>([
      { id: runId, status: "queued" },
    ]);
    setComposerDraftText(threadKey, "other work");
    beginQueuedRunEdit(threadKey, edit([image("kept")]), runs);
    removeQueuedRunEditAttachment(threadKey, "kept");

    appAtomRegistry.set(runs, [{ id: runId, status: "running" }]);

    expect(getQueuedRunEdit(threadKey)).toBeNull();
    expect(appAtomRegistry.get(threadComposerErrorsAtom)[threadKey]?.message).toBe(
      "That message already started, so the edit was discarded.",
    );
  });
});

describe("activeComposerDraftKey", () => {
  const threadKey = "env:thread";
  const editKey = queuedEditDraftKey(threadKey, RunId.make("run-1"));

  it("keeps a queued edit's draft while that edit is open", () => {
    expect(activeComposerDraftKey(threadKey, editKey, edit([]))).toBe(editKey);
  });

  it("falls back to the thread's draft once the edit has ended", () => {
    expect(activeComposerDraftKey(threadKey, editKey, null)).toBe(threadKey);
  });
});

it("blocks model and option picks while a queued edit save is in flight", () => {
  const ref = {
    environmentId: EnvironmentId.make("env-model-save"),
    threadId: ThreadId.make("thread"),
  };
  const threadKey = scopedThreadKey(ref.environmentId, ref.threadId);
  const originalSelection = { instanceId: ProviderInstanceId.make("codex"), model: "original" };
  const edited = { ...edit([]), modelSelection: originalSelection };
  const draftKey = queuedEditDraftKey(threadKey, edited.runId);
  const runs = Atom.make([{ id: edited.runId, status: "queued" }]);
  beginQueuedRunEdit(threadKey, edited, runs);
  const finishSave = startQueuedRunEditSave(threadKey)!;
  const changed = {
    ...originalSelection,
    model: "changed",
    options: [{ id: "effort", value: "high" }],
  };
  selectThreadModel({ ...ref, draftKey }, changed, mSource);
  expect(getComposerDraftSnapshot(draftKey).modelSelection).toEqual(originalSelection);
  finishSave(false);
  selectThreadModel({ ...ref, draftKey }, changed, mSource);
  expect(getComposerDraftSnapshot(draftKey).modelSelection).toEqual(changed);
});
