import { assert, it } from "@effect/vitest";
import { EventId, IsoDateTime, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectMemoryStore from "./ProjectMemoryStore.ts";

const seedProject = Effect.fn("test.seedProject")(function* (id: string, title: string) {
  const projects = yield* ProjectStore.ProjectStoreV2;
  const projectId = ProjectId.make(id);
  yield* projects.apply({
    sequence: 1,
    eventId: EventId.make(`event:create:${id}`),
    aggregateKind: "project",
    aggregateId: projectId,
    occurredAt: "2026-12-01T00:00:00.000Z",
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    type: "project.created",
    payload: {
      projectId,
      title,
      workspaceRoot: `/${id}`,
      defaultModelSelection: null,
      scripts: [],
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    },
  });
  return projectId;
});

const layerTest = Layer.mergeAll(ProjectMemoryStore.layer, ProjectStore.layer).pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

it("renders entries newest-first with thread links, postmortems, and compact caps", () => {
  assert.strictEqual(
    ProjectMemoryStore.renderProjectMemoryMarkdown({ projectTitle: "Sunbringer", entries: [] }),
    "",
  );

  const rendered = ProjectMemoryStore.renderProjectMemoryMarkdown({
    projectTitle: "Sunbringer",
    entries: [
      {
        threadId: ThreadId.make("thread-old"),
        threadTitle: "Old feature",
        threadLink: "[Old feature](t3-thread://v2/env-1/thread-old)",
        threadUpdatedAt: IsoDateTime.make("2026-12-01T10:00:00.000Z"),
        summary: {
          title: "Add project notes",
          task: "Added per-project markdown notes.",
          problem: "Users had no persistent scratchpad per project.",
          solution: "Added project_notes SQLite table and RPC handlers.",
          postmortem: null,
        },
      },
      {
        threadId: ThreadId.make("thread-new"),
        threadTitle: "Fix race",
        threadLink: "[Fix race](t3-thread://v2/env-1/thread-new)",
        threadUpdatedAt: IsoDateTime.make("2026-12-05T15:30:00.000Z"),
        summary: {
          title: "Fix save race",
          task: "Resolved optimistic concurrency bug on save.",
          problem: "Concurrent edits silently overwrote each other.",
          solution: "Checked expectedRevision inside a SQLite transaction.",
          postmortem: {
            introducedBy: "Initial write path used blind INSERT OR REPLACE.",
            resolvedBy: "Added revision check and conflict response.",
          },
        },
      },
    ],
  });

  assert.include(rendered, "# Project Memory: Sunbringer");
  assert.include(rendered, "`sunbringer_thread_read`");
  assert.isBelow(
    rendered.indexOf("## Fix save race (2026-12-05)"),
    rendered.indexOf("## Add project notes (2026-12-01)"),
  );
  assert.include(
    rendered,
    "- **Thread**: [Fix race](t3-thread://v2/env-1/thread-new) (`threadId: thread-new`)",
  );
  assert.include(rendered, "- **Postmortem**:");
  assert.include(
    rendered,
    "  - **How it was introduced**: Initial write path used blind INSERT OR REPLACE.",
  );
  assert.include(
    rendered,
    "  - **How it was resolved**: Added revision check and conflict response.",
  );

  const manyEntries = Array.from({ length: 85 }, (_, index) => ({
    threadId: ThreadId.make(`thread-${String(index).padStart(3, "0")}`),
    threadTitle: `Thread ${index}`,
    threadLink: `[Thread ${index}](t3-thread://v2/env-1/thread-${String(index).padStart(3, "0")})`,
    threadUpdatedAt: IsoDateTime.make(
      `2026-12-01T00:${String(Math.floor(index / 60)).padStart(2, "0")}:${String(index % 60).padStart(2, "0")}.000Z`,
    ),
    summary: {
      title: `Entry ${index}`,
      task: `Task ${index}`,
      problem: `Problem ${index}`,
      solution: `Solution ${index}`,
      postmortem: null,
    },
  }));
  const cappedByCount = ProjectMemoryStore.renderProjectMemoryMarkdown({
    projectTitle: "Capped",
    entries: manyEntries,
  });
  assert.include(cappedByCount, "_5 older memory entries omitted to keep Memory.md compact._");
  assert.include(cappedByCount, "## Entry 84");
  assert.notInclude(cappedByCount, "## Entry 0 (");

  const oversizedEntries = Array.from({ length: 40 }, (_, index) => ({
    threadId: ThreadId.make(`big-${String(index).padStart(2, "0")}`),
    threadTitle: `Big ${index}`,
    threadLink: `[Big ${index}](t3-thread://v2/env-1/big-${String(index).padStart(2, "0")})`,
    threadUpdatedAt: IsoDateTime.make(`2026-12-01T00:00:${String(index).padStart(2, "0")}.000Z`),
    summary: {
      title: `Big entry ${index}`,
      task: "A".repeat(800),
      problem: "B".repeat(800),
      solution: "C".repeat(800),
      postmortem: null,
    },
  }));
  const cappedByBytes = ProjectMemoryStore.renderProjectMemoryMarkdown({
    projectTitle: "Bytes",
    entries: oversizedEntries,
  });
  assert.isAtMost(Buffer.byteLength(cappedByBytes, "utf8"), 48 * 1024);
  assert.include(cappedByBytes, "omitted to keep Memory.md compact._");

  const newest = oversizedEntries.at(-1)!;
  const oversized = {
    ...newest,
    summary: { ...newest.summary, solution: "🧩".repeat(15 * 1024) },
  };
  for (const totalEntries of [1, 125]) {
    const memory = ProjectMemoryStore.renderProjectMemoryMarkdown({
      projectTitle: "Bytes",
      entries: [oversized],
      totalEntries,
    });
    assert.isAtMost(Buffer.byteLength(memory, "utf8"), 48 * 1024);
    assert.include(memory, "## Big entry 39 (2026-12-01)");
    assert.include(memory, `- **Thread**: ${newest.threadLink} (\`threadId: ${newest.threadId}\`)`);
    assert.include(memory, "🧩…");
    assert.notInclude(memory, "�");
    if (totalEntries > 1) assert.include(memory, "_124 older memory entries omitted");
  }
});

it.layer(layerTest)("ProjectMemoryStore", (it) => {
  it.effect("rebuilds only changed projects when pruning or purging a thread across projects", () =>
    Effect.gen(function* () {
      const store = yield* ProjectMemoryStore.ProjectMemoryStore;
      const first = yield* seedProject("project-first", "First");
      const second = yield* seedProject("project-second", "Second");
      const shared = ThreadId.make("thread-moved");
      const keep = ThreadId.make("thread-keep");
      const stale = ThreadId.make("thread-stale");
      const timestamp = IsoDateTime.make("2026-12-05T10:00:00.000Z");
      for (const projectId of [first, second]) {
        for (const threadId of [shared, keep, stale]) {
          yield* store.upsertThreadEntry({
            projectId,
            threadId,
            threadTitle: threadId,
            threadLink: `[${threadId}](t3-thread://v2/env-1/${threadId})`,
            sourceRunId: RunId.make(`run-${threadId}`),
            sourceRunCount: 1,
            threadUpdatedAt: timestamp,
            skipped: false,
            summary: { title: threadId, task: "Task", problem: "", solution: "", postmortem: null },
            updatedAt: timestamp,
          });
        }
      }
      yield* store.deleteThreadEntry(first, stale, timestamp);
      yield* store.deleteThreadEntry(first, stale, timestamp);
      yield* store.pruneEntriesNotIn(second, [shared, keep], timestamp);
      yield* store.deleteEntriesForThread(shared, timestamp);
      yield* store.deleteEntriesForThread(shared, timestamp);
      for (const projectId of [first, second]) {
        const memory = yield* store.readMemory(projectId);
        assert.strictEqual(memory.revision, 5);
        assert.strictEqual(memory.entryCount, 1);
        assert.include(memory.content, keep);
        assert.notInclude(memory.content, shared);
        assert.notInclude(memory.content, stale);
        assert.isTrue(Option.isNone(yield* store.getEntry(projectId, shared)));
      }
      yield* store.pruneEntriesNotIn(first, [], timestamp);
      assert.strictEqual((yield* store.readMemory(first)).content, "");
      assert.strictEqual((yield* store.readMemory(second)).revision, 5);
    }),
  );

  it.effect("counts all entries but never decodes summaries older than the render window", () =>
    Effect.gen(function* () {
      const store = yield* ProjectMemoryStore.ProjectMemoryStore;
      const sql = yield* SqlClient.SqlClient;
      const projectId = yield* seedProject("project-many", "Many");
      const timestamp = IsoDateTime.make("2026-12-05T10:00:00.000Z");
      yield* sql`
        WITH RECURSIVE entries(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM entries WHERE n < 85)
        INSERT INTO project_memory_entries (
          project_id, thread_id, thread_title, thread_link, source_run_id, source_run_count,
          thread_updated_at, entry_json, entry_markdown, updated_at
        )
        SELECT ${projectId}, printf('thread-%02d', n), 'Title', 'link', 'run', 1,
          ${timestamp}, CASE WHEN n > 80 THEN 'invalid' ELSE
            '{"title":"Title","task":"","problem":"","solution":"","postmortem":null}' END,
          '', ${timestamp} FROM entries
      `;
      yield* store.deleteThreadEntry(projectId, ThreadId.make("thread-85"), timestamp);
      const memory = yield* store.readMemory(projectId);
      assert.strictEqual(memory.entryCount, 84);
      assert.include(memory.content, "thread-80");
      assert.notInclude(memory.content, "thread-81");
      assert.include(memory.content, "_4 older memory entries omitted");
    }),
  );

  it.effect(
    "reads empty state, upserts entries atomically, tracks skipped entries, records backfill, and clears on project delete",
    () =>
      Effect.gen(function* () {
        const store = yield* ProjectMemoryStore.ProjectMemoryStore;
        const projects = yield* ProjectStore.ProjectStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const projectId = yield* seedProject("project-memory-1", "Alpha");

        const missingError = yield* Effect.flip(store.readMemory(ProjectId.make("missing")));
        assert.strictEqual(missingError.reason, "project-not-found");

        assert.deepStrictEqual(yield* store.readMemory(projectId), {
          projectId,
          content: "",
          entryCount: 0,
          revision: 0,
          updatedAt: null,
          lastBackfillAt: null,
        });

        const first = yield* store.upsertThreadEntry({
          projectId,
          threadId: ThreadId.make("thread-1"),
          threadTitle: "Implement auth",
          threadLink: "[Implement auth](t3-thread://v2/env-1/thread-1)",
          sourceRunId: RunId.make("run-1"),
          sourceRunCount: 1,
          threadUpdatedAt: IsoDateTime.make("2026-12-02T10:00:00.000Z"),
          skipped: false,
          summary: {
            title: "Implement auth middleware",
            task: "Added bearer token validation.",
            problem: "Routes accepted unauthenticated calls.",
            solution: "Validated signed tokens in middleware.",
            postmortem: null,
          },
          updatedAt: IsoDateTime.make("2026-12-02T10:01:00.000Z"),
        });

        assert.strictEqual(first.entryCount, 1);
        assert.strictEqual(first.revision, 1);
        assert.strictEqual(first.updatedAt, "2026-12-02T10:01:00.000Z");
        assert.isNull(first.lastBackfillAt);
        assert.include(first.content, "## Implement auth middleware (2026-12-02)");

        const storedEntry = Option.getOrThrow(
          yield* store.getEntry(projectId, ThreadId.make("thread-1")),
        );
        assert.strictEqual(storedEntry.sourceRunId, "run-1");
        assert.strictEqual(storedEntry.sourceRunCount, 1);
        assert.isFalse(storedEntry.skipped);
        assert.isFalse(storedEntry.hasPostmortem);

        // Skipped threads are stored for deduplication without entering Memory.md.
        const afterSkip = yield* store.upsertThreadEntry({
          projectId,
          threadId: ThreadId.make("thread-chat"),
          threadTitle: "Hello",
          threadLink: "[Hello](t3-thread://v2/env-1/thread-chat)",
          sourceRunId: RunId.make("run-chat"),
          sourceRunCount: 1,
          threadUpdatedAt: IsoDateTime.make("2026-12-03T10:00:00.000Z"),
          skipped: true,
          summary: { title: "", task: "", problem: "", solution: "", postmortem: null },
          updatedAt: IsoDateTime.make("2026-12-03T10:01:00.000Z"),
        });
        assert.strictEqual(afterSkip.entryCount, 1);
        assert.strictEqual(afterSkip.revision, 2);
        assert.notInclude(afterSkip.content, "thread-chat");

        const skippedEntry = Option.getOrThrow(
          yield* store.getEntry(projectId, ThreadId.make("thread-chat")),
        );
        assert.isTrue(skippedEntry.skipped);

        const afterBackfill = yield* store.recordBackfill(
          projectId,
          IsoDateTime.make("2026-12-04T00:00:00.000Z"),
        );
        assert.strictEqual(afterBackfill.lastBackfillAt, "2026-12-04T00:00:00.000Z");
        assert.strictEqual(afterBackfill.entryCount, 1);
        assert.strictEqual(afterBackfill.revision, 2);

        // Recording backfill on a fresh project creates an empty revision-1 row.
        const freshProjectId = yield* seedProject("project-memory-fresh", "Fresh");
        const freshBackfill = yield* store.recordBackfill(
          freshProjectId,
          IsoDateTime.make("2026-12-04T01:00:00.000Z"),
        );
        assert.deepStrictEqual(freshBackfill, {
          projectId: freshProjectId,
          content: "",
          entryCount: 0,
          revision: 1,
          updatedAt: "2026-12-04T01:00:00.000Z",
          lastBackfillAt: "2026-12-04T01:00:00.000Z",
        });

        // Deleting a project deletes both its memory document and per-thread entries.
        yield* projects.apply({
          sequence: 2,
          eventId: EventId.make("event:delete:project-memory-1"),
          aggregateKind: "project",
          aggregateId: projectId,
          occurredAt: "2026-12-05T00:00:00.000Z",
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          type: "project.deleted",
          payload: { projectId, deletedAt: "2026-12-05T00:00:00.000Z" },
        });

        assert.strictEqual(
          (yield* Effect.flip(store.readMemory(projectId))).reason,
          "project-not-found",
        );
        assert.deepStrictEqual(
          yield* sql`SELECT project_id FROM project_memories WHERE project_id = ${projectId}`,
          [],
        );
        assert.deepStrictEqual(
          yield* sql`SELECT project_id FROM project_memory_entries WHERE project_id = ${projectId}`,
          [],
        );
      }),
  );
});
