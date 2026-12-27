import type { IsoDateTime, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProjectMemoryError, type ProjectMemory } from "@t3tools/contracts/project";
import type { ProjectMemoryEntrySummary } from "@t3tools/provider-core/server/textGeneration";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

const MAX_RENDERED_MEMORY_ENTRIES = 80;
const MAX_RENDERED_MEMORY_BYTES = 48 * 1024;

const StoredPostmortemSchema = Schema.Struct({
  introducedBy: Schema.String,
  resolvedBy: Schema.String,
});

const StoredMemoryEntrySummarySchema = Schema.Struct({
  title: Schema.String,
  task: Schema.String,
  problem: Schema.String,
  solution: Schema.String,
  postmortem: Schema.NullOr(StoredPostmortemSchema),
});

const StoredMemoryEntrySummaryJson = Schema.fromJsonString(StoredMemoryEntrySummarySchema);
const encodeSummaryJson = Schema.encodeEffect(StoredMemoryEntrySummaryJson);
const decodeSummaryJson = Schema.decodeEffect(StoredMemoryEntrySummaryJson);
const encodeThreadIds = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));

export interface ProjectMemoryRenderedEntry {
  readonly threadId: ThreadId;
  readonly threadTitle: string;
  readonly threadLink: string;
  readonly threadUpdatedAt: IsoDateTime;
  readonly summary: ProjectMemoryEntrySummary;
}

export interface ProjectMemoryStoredEntry {
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
  readonly threadTitle: string;
  readonly threadLink: string;
  readonly sourceRunId: RunId;
  readonly sourceRunCount: number;
  readonly threadUpdatedAt: IsoDateTime;
  readonly skipped: boolean;
  readonly hasPostmortem: boolean;
  readonly summary: ProjectMemoryEntrySummary;
  readonly entryMarkdown: string;
  readonly updatedAt: IsoDateTime;
}

export interface UpsertProjectMemoryThreadEntryInput {
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
  readonly threadTitle: string;
  readonly threadLink: string;
  readonly sourceRunId: RunId;
  readonly sourceRunCount: number;
  readonly threadUpdatedAt: IsoDateTime;
  readonly skipped: boolean;
  readonly summary: ProjectMemoryEntrySummary;
  readonly updatedAt: IsoDateTime;
}

function normalizeSingleLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function formatEntryDate(iso: string): string {
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(iso);
  if (match !== null) return match[1]!;
  return DateTime.make(iso).pipe(
    Option.map((value) => DateTime.formatIso(value).slice(0, 10)),
    Option.getOrElse(() => iso),
  );
}

function compareEntriesNewestFirst(
  a: Pick<ProjectMemoryRenderedEntry, "threadUpdatedAt" | "threadId">,
  b: Pick<ProjectMemoryRenderedEntry, "threadUpdatedAt" | "threadId">,
): number {
  if (a.threadUpdatedAt !== b.threadUpdatedAt) {
    return a.threadUpdatedAt < b.threadUpdatedAt ? 1 : -1;
  }
  return a.threadId < b.threadId ? -1 : a.threadId > b.threadId ? 1 : 0;
}

function truncateUtf8(value: string, byteLimit: number): string {
  if (Buffer.byteLength(value) <= byteLimit) return value;
  // Buffer.write stops before a partial UTF-8 character.
  const buffer = Buffer.alloc(byteLimit - Buffer.byteLength("…"));
  const written = buffer.write(value);
  return `${buffer.toString("utf8", 0, written)}…`;
}

function renderEntryMarkdown(
  entry: ProjectMemoryRenderedEntry,
  budget = MAX_RENDERED_MEMORY_BYTES,
): string {
  const entryTitle =
    normalizeSingleLine(entry.summary.title) ||
    normalizeSingleLine(entry.threadTitle) ||
    entry.threadId;
  const date = formatEntryDate(entry.threadUpdatedAt);
  const heading = `## ${entryTitle} (${date})\n- **Thread**: ${entry.threadLink} (\`threadId: ${entry.threadId}\`)`;
  const fields = [
    { label: "- **Task**: ", text: normalizeSingleLine(entry.summary.task) },
    { label: "- **Problem**: ", text: normalizeSingleLine(entry.summary.problem) },
    { label: "- **Solution**: ", text: normalizeSingleLine(entry.summary.solution) },
  ];
  if (entry.summary.postmortem !== null) {
    const introducedBy = normalizeSingleLine(entry.summary.postmortem.introducedBy);
    const resolvedBy = normalizeSingleLine(entry.summary.postmortem.resolvedBy);
    if (introducedBy || resolvedBy) fields.push({ label: "- **Postmortem**:", text: "" });
    if (introducedBy) fields.push({ label: "  - **How it was introduced**: ", text: introducedBy });
    if (resolvedBy) fields.push({ label: "  - **How it was resolved**: ", text: resolvedBy });
  }
  const available =
    budget -
    Buffer.byteLength(heading) -
    fields.reduce((sum, field) => sum + 1 + Buffer.byteLength(field.label), 0);
  const sizes = fields.map((field) => Buffer.byteLength(field.text));
  if (sizes.reduce((sum, size) => sum + size, 0) > available) {
    // Share the remaining bytes among long fields after preserving short fields in full.
    let remaining = available;
    const shortestFirst = fields
      .map((field, index) => ({ field, size: sizes[index]! }))
      .sort((a, b) => a.size - b.size);
    for (const [index, { field, size }] of shortestFirst.entries()) {
      const limit = Math.floor(remaining / (shortestFirst.length - index));
      if (size > limit && limit < Buffer.byteLength("…")) return "";
      field.text = truncateUtf8(field.text, limit);
      remaining -= Buffer.byteLength(field.text);
    }
  }
  return [heading, ...fields.map(({ label, text }) => label + text)].join("\n");
}

function omittedEntriesFooter(count: number): string {
  return `_${count} older memory ${count === 1 ? "entry" : "entries"} omitted to keep Memory.md compact._`;
}

export function renderProjectMemoryMarkdown(input: {
  readonly projectTitle: string;
  readonly entries: ReadonlyArray<ProjectMemoryRenderedEntry>;
  readonly totalEntries?: number;
}): string {
  if (input.entries.length === 0) return "";
  const totalEntries = input.totalEntries ?? input.entries.length;
  const sorted = [...input.entries].sort(compareEntriesNewestFirst);
  const projectTitle = truncateUtf8(
    normalizeSingleLine(input.projectTitle) || "Untitled Project",
    MAX_RENDERED_MEMORY_BYTES / 2,
  );
  const header = [
    `# Project Memory: ${projectTitle}`,
    "",
    "> Cross-session task history and postmortems maintained by Sunbringer.",
    "> Each entry links to its source thread; call `sunbringer_thread_read` with the entry's `threadId` for full context.",
  ].join("\n");

  const sections: Array<string> = [header];
  let usedBytes = Buffer.byteLength(header, "utf8");
  let included = 0;

  for (const entry of sorted) {
    if (included >= MAX_RENDERED_MEMORY_ENTRIES) break;
    const remainingAfter = totalEntries - (included + 1);
    const footerBytes =
      remainingAfter > 0 ? 2 + Buffer.byteLength(omittedEntriesFooter(remainingAfter), "utf8") : 0;
    const rendered = renderEntryMarkdown(
      entry,
      MAX_RENDERED_MEMORY_BYTES - usedBytes - 2 - footerBytes,
    );
    if (!rendered) break;
    sections.push(rendered);
    usedBytes += 2 + Buffer.byteLength(rendered, "utf8");
    included += 1;
  }

  const omitted = totalEntries - included;
  if (omitted > 0) {
    sections.push(omittedEntriesFooter(omitted));
  }

  return sections.join("\n\n");
}

interface StoredEntryRow {
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
  readonly threadTitle: string;
  readonly threadLink: string;
  readonly sourceRunId: RunId;
  readonly sourceRunCount: number;
  readonly threadUpdatedAt: IsoDateTime;
  readonly skipped: number;
  readonly hasPostmortem: number;
  readonly entryJson: string;
  readonly entryMarkdown: string;
  readonly updatedAt: IsoDateTime;
}

interface RenderedEntryRow {
  readonly threadId: ThreadId;
  readonly threadTitle: string;
  readonly threadLink: string;
  readonly threadUpdatedAt: IsoDateTime;
  readonly entryJson: string;
}

export class ProjectMemoryStore extends Context.Service<
  ProjectMemoryStore,
  {
    readonly readMemory: (projectId: ProjectId) => Effect.Effect<ProjectMemory, ProjectMemoryError>;
    readonly getEntry: (
      projectId: ProjectId,
      threadId: ThreadId,
    ) => Effect.Effect<Option.Option<ProjectMemoryStoredEntry>, ProjectMemoryError>;
    readonly upsertThreadEntry: (
      input: UpsertProjectMemoryThreadEntryInput,
    ) => Effect.Effect<ProjectMemory, ProjectMemoryError>;
    readonly deleteThreadEntry: (
      projectId: ProjectId,
      threadId: ThreadId,
      updatedAt: IsoDateTime,
    ) => Effect.Effect<void, ProjectMemoryError>;
    readonly deleteEntriesForThread: (
      threadId: ThreadId,
      updatedAt: IsoDateTime,
    ) => Effect.Effect<void, ProjectMemoryError>;
    readonly pruneEntriesNotIn: (
      projectId: ProjectId,
      validThreadIds: ReadonlyArray<ThreadId>,
      updatedAt: IsoDateTime,
    ) => Effect.Effect<void, ProjectMemoryError>;
    readonly recordBackfill: (
      projectId: ProjectId,
      timestamp: IsoDateTime,
    ) => Effect.Effect<ProjectMemory, ProjectMemoryError>;
  }
>()("t3/project/ProjectMemoryStore") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Shares the enclosing read or transaction span.
  const selectMemory = Effect.fnUntraced(function* (projectId: ProjectId) {
    const [memory] = yield* sql<ProjectMemory>`
      SELECT
        p.project_id AS "projectId",
        COALESCE(m.content, '') AS "content",
        COALESCE(m.entry_count, 0) AS "entryCount",
        COALESCE(m.revision, 0) AS "revision",
        m.updated_at AS "updatedAt",
        m.last_backfill_at AS "lastBackfillAt"
      FROM projection_projects p
      LEFT JOIN project_memories m ON m.project_id = p.project_id
      WHERE p.project_id = ${projectId} AND p.deleted_at IS NULL
    `;
    if (memory === undefined) {
      return yield* new ProjectMemoryError({ projectId, reason: "project-not-found" });
    }
    return memory;
  });

  // Shares the enclosing write transaction span.
  const requireActiveProjectTitle = Effect.fnUntraced(function* (projectId: ProjectId) {
    const [project] = yield* sql<{ readonly title: string }>`
      SELECT title
      FROM projection_projects
      WHERE project_id = ${projectId} AND deleted_at IS NULL
    `;
    if (project === undefined) {
      return yield* new ProjectMemoryError({ projectId, reason: "project-not-found" });
    }
    return project.title;
  });

  const readMemory: ProjectMemoryStore["Service"]["readMemory"] = Effect.fn(
    "ProjectMemoryStore.readMemory",
  )(function (projectId) {
    return selectMemory(projectId).pipe(
      NodeSqliteClient.readOnly,
      Effect.catchTags({
        SqlError: (cause) =>
          Effect.fail(new ProjectMemoryError({ projectId, reason: "read", cause })),
      }),
    );
  });

  const getEntry: ProjectMemoryStore["Service"]["getEntry"] = Effect.fn(
    "ProjectMemoryStore.getEntry",
  )(function* (projectId, threadId) {
    const [row] = yield* sql<StoredEntryRow>`
      SELECT
        project_id AS "projectId",
        thread_id AS "threadId",
        thread_title AS "threadTitle",
        thread_link AS "threadLink",
        source_run_id AS "sourceRunId",
        source_run_count AS "sourceRunCount",
        thread_updated_at AS "threadUpdatedAt",
        skipped,
        has_postmortem AS "hasPostmortem",
        entry_json AS "entryJson",
        entry_markdown AS "entryMarkdown",
        updated_at AS "updatedAt"
      FROM project_memory_entries
      WHERE project_id = ${projectId} AND thread_id = ${threadId}
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.catchTags({
        SqlError: (cause) =>
          Effect.fail(new ProjectMemoryError({ projectId, reason: "read", cause })),
      }),
    );
    if (row === undefined) return Option.none();
    const summary = yield* decodeSummaryJson(row.entryJson).pipe(
      Effect.catchTags({
        SchemaError: (cause) =>
          Effect.fail(new ProjectMemoryError({ projectId, reason: "read", cause })),
      }),
    );
    return Option.some({
      projectId: row.projectId,
      threadId: row.threadId,
      threadTitle: row.threadTitle,
      threadLink: row.threadLink,
      sourceRunId: row.sourceRunId,
      sourceRunCount: row.sourceRunCount,
      threadUpdatedAt: row.threadUpdatedAt,
      skipped: row.skipped !== 0,
      hasPostmortem: row.hasPostmortem !== 0,
      summary,
      entryMarkdown: row.entryMarkdown,
      updatedAt: row.updatedAt,
    });
  });

  // The caller owns the write span and transaction for both the entries and their document.
  const rebuild = Effect.fnUntraced(function* (
    projectId: ProjectId,
    projectTitle: string,
    updatedAt: IsoDateTime,
  ) {
    const [total] = yield* sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count FROM project_memory_entries WHERE project_id = ${projectId} AND skipped = 0
    `;
    const totalCount = total!.count;
    const rows = yield* sql<RenderedEntryRow>`
      SELECT
        thread_id AS "threadId",
        thread_title AS "threadTitle",
        thread_link AS "threadLink",
        thread_updated_at AS "threadUpdatedAt",
        entry_json AS "entryJson"
      FROM project_memory_entries
      WHERE project_id = ${projectId} AND skipped = 0
      ORDER BY thread_updated_at DESC, thread_id ASC
      LIMIT ${MAX_RENDERED_MEMORY_ENTRIES}
    `;

    const entries: Array<ProjectMemoryRenderedEntry> = [];
    for (const row of rows) {
      const summary = yield* decodeSummaryJson(row.entryJson);
      entries.push({
        threadId: row.threadId,
        threadTitle: row.threadTitle,
        threadLink: row.threadLink,
        threadUpdatedAt: row.threadUpdatedAt,
        summary,
      });
    }

    const content = renderProjectMemoryMarkdown({
      projectTitle,
      entries,
      totalEntries: totalCount,
    });
    yield* sql`
      INSERT INTO project_memories (
        project_id,
        content,
        entry_count,
        revision,
        updated_at,
        last_backfill_at
      )
      VALUES (
        ${projectId},
        ${content},
        ${totalCount},
        1,
        ${updatedAt},
        NULL
      )
      ON CONFLICT (project_id) DO UPDATE SET
        content = excluded.content,
        entry_count = excluded.entry_count,
        revision = project_memories.revision + 1,
        updated_at = excluded.updated_at
    `;
  });

  const writeTransaction = <A>(
    effect: Effect.Effect<A, SqlError.SqlError | Schema.SchemaError | ProjectMemoryError>,
    projectId?: ProjectId,
  ) =>
    sql.withTransaction(effect).pipe(
      Effect.mapError((cause) =>
        cause._tag === "ProjectMemoryError"
          ? cause
          : new ProjectMemoryError({
              ...(projectId === undefined ? {} : { projectId }),
              reason: "write",
              cause,
            }),
      ),
    );

  const upsertThreadEntry: ProjectMemoryStore["Service"]["upsertThreadEntry"] = Effect.fn(
    "ProjectMemoryStore.upsertThreadEntry",
  )(
    function* (input) {
      const projectTitle = yield* requireActiveProjectTitle(input.projectId);
      const entryJson = yield* encodeSummaryJson(input.summary);
      const entryMarkdown = input.skipped
        ? ""
        : renderEntryMarkdown({
            threadId: input.threadId,
            threadTitle: input.threadTitle,
            threadLink: input.threadLink,
            threadUpdatedAt: input.threadUpdatedAt,
            summary: input.summary,
          });
      const hasPostmortem =
        !input.skipped &&
        input.summary.postmortem !== null &&
        (normalizeSingleLine(input.summary.postmortem.introducedBy).length > 0 ||
          normalizeSingleLine(input.summary.postmortem.resolvedBy).length > 0)
          ? 1
          : 0;

      yield* sql`
        INSERT INTO project_memory_entries (
          project_id,
          thread_id,
          thread_title,
          thread_link,
          source_run_id,
          source_run_count,
          thread_updated_at,
          skipped,
          has_postmortem,
          entry_json,
          entry_markdown,
          updated_at
        )
        VALUES (
          ${input.projectId},
          ${input.threadId},
          ${input.threadTitle},
          ${input.threadLink},
          ${input.sourceRunId},
          ${input.sourceRunCount},
          ${input.threadUpdatedAt},
          ${input.skipped ? 1 : 0},
          ${hasPostmortem},
          ${entryJson},
          ${entryMarkdown},
          ${input.updatedAt}
        )
        ON CONFLICT (project_id, thread_id) DO UPDATE SET
          thread_title = excluded.thread_title,
          thread_link = excluded.thread_link,
          source_run_id = excluded.source_run_id,
          source_run_count = excluded.source_run_count,
          thread_updated_at = excluded.thread_updated_at,
          skipped = excluded.skipped,
          has_postmortem = excluded.has_postmortem,
          entry_json = excluded.entry_json,
          entry_markdown = excluded.entry_markdown,
          updated_at = excluded.updated_at
      `;

      yield* rebuild(input.projectId, projectTitle, input.updatedAt);
      return yield* selectMemory(input.projectId);
    },
    (effect, input) => writeTransaction(effect, input.projectId),
  );

  // Both deletion methods share this transaction, including the active-project check.
  const deleteEntries = Effect.fnUntraced(function* (
    threadId: ThreadId,
    updatedAt: IsoDateTime,
    projectId?: ProjectId,
  ) {
    const affected = yield* sql<{ readonly projectId: ProjectId }>`
      DELETE FROM project_memory_entries
      WHERE thread_id = ${threadId} ${projectId === undefined ? sql`` : sql`AND project_id = ${projectId}`}
      RETURNING project_id AS "projectId"
    `;
    for (const row of affected) {
      const title = yield* requireActiveProjectTitle(row.projectId).pipe(
        Effect.catchTags({ ProjectMemoryError: () => Effect.undefined }),
      );
      if (title !== undefined) yield* rebuild(row.projectId, title, updatedAt);
    }
  });

  const deleteThreadEntry: ProjectMemoryStore["Service"]["deleteThreadEntry"] = Effect.fn(
    "ProjectMemoryStore.deleteThreadEntry",
  )(function (projectId, threadId, updatedAt) {
    return writeTransaction(deleteEntries(threadId, updatedAt, projectId), projectId);
  });

  const deleteEntriesForThread: ProjectMemoryStore["Service"]["deleteEntriesForThread"] = Effect.fn(
    "ProjectMemoryStore.deleteEntriesForThread",
  )(function (threadId, updatedAt) {
    return writeTransaction(deleteEntries(threadId, updatedAt));
  });

  const pruneEntriesNotIn: ProjectMemoryStore["Service"]["pruneEntriesNotIn"] = Effect.fn(
    "ProjectMemoryStore.pruneEntriesNotIn",
  )(
    function* (projectId, validThreadIds, updatedAt) {
      const projectTitle = yield* requireActiveProjectTitle(projectId);
      yield* sql`
        DELETE FROM project_memory_entries
        WHERE project_id = ${projectId}
          AND thread_id NOT IN (SELECT value FROM json_each(${yield* encodeThreadIds(validThreadIds)}))
      `;
      const [changes] = yield* sql<{ readonly count: number }>`SELECT changes() AS count`;
      if (changes!.count > 0) yield* rebuild(projectId, projectTitle, updatedAt);
    },
    (effect, projectId) => writeTransaction(effect, projectId),
  );

  const recordBackfill: ProjectMemoryStore["Service"]["recordBackfill"] = Effect.fn(
    "ProjectMemoryStore.recordBackfill",
  )(
    function* (projectId, timestamp) {
      yield* requireActiveProjectTitle(projectId);
      yield* sql`
        INSERT INTO project_memories (
          project_id,
          content,
          entry_count,
          revision,
          updated_at,
          last_backfill_at
        )
        VALUES (
          ${projectId},
          '',
          0,
          1,
          ${timestamp},
          ${timestamp}
        )
        ON CONFLICT (project_id) DO UPDATE SET
          last_backfill_at = excluded.last_backfill_at
      `;
      return yield* selectMemory(projectId);
    },
    (effect, projectId) => writeTransaction(effect, projectId),
  );

  return ProjectMemoryStore.of({
    readMemory,
    getEntry,
    upsertThreadEntry,
    deleteThreadEntry,
    deleteEntriesForThread,
    pruneEntriesNotIn,
    recordBackfill,
  });
});

export const layer = Layer.effect(ProjectMemoryStore, make);
