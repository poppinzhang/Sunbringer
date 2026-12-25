import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EventId, ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectStore from "./ProjectStore.ts";

const existingProject = Effect.fn("test.existingProject")(function* (id: string) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
    VALUES (${id}, ${id}, ${"/" + id}, '[]', '2026-12-01', '2026-12-01')
  `;
  return ProjectId.make(id);
});

it.effect(
  "reopens the project's Markdown verbatim and keeps shells and other projects independent",
  () =>
    Effect.gen(function* () {
      const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      const dbPath = (yield* Path.Path).join(directory, "statev2.sqlite");
      const storage = ProjectStore.layer.pipe(
        Layer.provideMerge(SqlitePersistence.layerFromPath(dbPath)),
      );
      const content = "# 新项目\n\n- List  \n- [ ] Pending\n- [x] Done\n";
      const empty = { content: "", revision: 0 };
      const { projectId, otherId } = yield* Effect.gen(function* () {
        const projects = yield* ProjectStore.ProjectStoreV2;
        const projectId = yield* existingProject("project-with-note");
        const otherId = yield* existingProject("other-project");
        const shells = yield* projects.listShells();
        assert.deepStrictEqual(yield* projects.readNote(projectId), empty);
        const input = { projectId, content, expectedRevision: 0 };
        const saved = yield* projects.saveNote(input);
        assert.deepStrictEqual(saved, { status: "saved", note: { content, revision: 1 } });
        assert.deepStrictEqual(yield* projects.saveNote(input), saved);
        assert.deepStrictEqual(yield* projects.listShells(), shells);
        return { projectId, otherId };
      }).pipe(Effect.provide(storage));

      yield* Effect.gen(function* () {
        const projects = yield* ProjectStore.ProjectStoreV2;
        assert.deepStrictEqual(yield* projects.readNote(projectId), { content, revision: 1 });
        assert.deepStrictEqual(yield* projects.readNote(otherId), empty);
        const invalid = yield* Effect.flip(
          projects.saveNote({ projectId, expectedRevision: 1, content: "\ud800" }),
        );
        assert.strictEqual(invalid.reason, "invalid-text");
        const cleared = yield* projects.saveNote({ projectId, expectedRevision: 1, content: "" });
        assert.deepStrictEqual(cleared, { status: "saved", note: { content: "", revision: 2 } });
        assert.deepStrictEqual(
          yield* projects.saveNote({ projectId, content, expectedRevision: 0 }),
          {
            status: "conflict",
            note: cleared.note,
          },
        );
        assert.deepStrictEqual(yield* projects.readNote(projectId), cleared.note);
      }).pipe(Effect.provide(storage));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.layer(ProjectStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory)))(
  "project note saves",
  (it) => {
    it.effect(
      "lets one of two competing edits commit and returns that revision to the other writer",
      () =>
        Effect.gen(function* () {
          const projects = yield* ProjectStore.ProjectStoreV2;
          const projectId = yield* existingProject("concurrent-note");
          const results = yield* Effect.forEach(
            ["First draft", "Second draft"],
            (content) => projects.saveNote({ projectId, content, expectedRevision: 0 }),
            { concurrency: "unbounded" },
          );
          const stored = yield* projects.readNote(projectId);
          assert.sameMembers(
            results.map((result) => result.status),
            ["saved", "conflict"],
          );
          assert.strictEqual(stored.revision, 1);
          for (const result of results) assert.deepStrictEqual(result.note, stored);
          assert.include(["First draft", "Second draft"], stored.content);
        }),
    );

    it.effect("refuses access after project deletion and discards the deleted project's note", () =>
      Effect.gen(function* () {
        const projects = yield* ProjectStore.ProjectStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const projectId = yield* existingProject("deleted-note");
        yield* projects.saveNote({ projectId, content: "Discard on delete", expectedRevision: 0 });
        yield* projects.apply({
          type: "project.deleted",
          sequence: 2,
          eventId: EventId.make("delete-note-project"),
          aggregateKind: "project",
          aggregateId: projectId,
          occurredAt: "2026-12-02",
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          payload: { projectId, deletedAt: "2026-12-02" },
        });
        assert.strictEqual(
          (yield* Effect.flip(projects.readNote(projectId))).reason,
          "project-not-found",
        );
        const writeError = yield* Effect.flip(
          projects.saveNote({ projectId, content: "", expectedRevision: 0 }),
        );
        assert.strictEqual(writeError.reason, "project-not-found");
        assert.deepStrictEqual(
          yield* sql`SELECT project_id FROM project_notes WHERE project_id = ${projectId}`,
          [],
        );
      }),
    );
  },
);
