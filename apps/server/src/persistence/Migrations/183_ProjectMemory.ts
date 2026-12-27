import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE project_memories (
      project_id TEXT PRIMARY KEY NOT NULL REFERENCES projection_projects(project_id) ON DELETE CASCADE,
      content TEXT NOT NULL,
      entry_count INTEGER NOT NULL DEFAULT 0,
      revision INTEGER NOT NULL CHECK (revision > 0),
      updated_at TEXT NOT NULL,
      last_backfill_at TEXT
    )
  `;
  yield* sql`
    CREATE TABLE project_memory_entries (
      project_id TEXT NOT NULL REFERENCES projection_projects(project_id) ON DELETE CASCADE,
      thread_id TEXT NOT NULL,
      thread_title TEXT NOT NULL,
      thread_link TEXT NOT NULL,
      source_run_id TEXT NOT NULL,
      source_run_count INTEGER NOT NULL,
      thread_updated_at TEXT NOT NULL,
      skipped INTEGER NOT NULL DEFAULT 0,
      has_postmortem INTEGER NOT NULL DEFAULT 0,
      entry_json TEXT NOT NULL,
      entry_markdown TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (project_id, thread_id)
    )
  `;
  yield* sql`
    CREATE INDEX idx_project_memory_entries_project_order
      ON project_memory_entries (project_id, skipped, thread_updated_at DESC, thread_id ASC)
  `;
  yield* sql`
    CREATE INDEX idx_project_memory_entries_thread
      ON project_memory_entries (thread_id)
  `;
});
