import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE project_notes (
      project_id TEXT PRIMARY KEY NOT NULL REFERENCES projection_projects(project_id) ON DELETE CASCADE,
      content TEXT NOT NULL,
      revision INTEGER NOT NULL CHECK (revision > 0)
    )
  `;
});
