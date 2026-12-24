import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))(
  "180_ScopedMessageSearchThreadTriggers",
  (it) => {
    it.effect("indexes old side chats and follows archive and restore in both indexes", () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 179 });
        const now = "2026-12-01T00:00:00.000Z";
        yield* sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          created_at, updated_at, payload_json
        ) VALUES ('side', 'project', 'side', 'codex', 'default', 'default',
          ${now}, ${now}, '{"lineage":{"sideChat":true}}')
      `;
        yield* sql`
        INSERT INTO orchestration_v2_projection_messages (
          message_id, thread_id, role, streaming, created_at, updated_at, payload_json, cjk_bigrams
        ) VALUES ('old', 'side', 'user', 0, ${now}, ${now},
          '{"text":"Rozpoznanie obsługiwanego wzorca 検索"}', '検索')
      `;
        // Earlier migrations use today's trigger factory. Reproduce the old missing rows.
        yield* sql`DELETE FROM orchestration_v2_message_search`;
        yield* sql`DELETE FROM orchestration_v2_message_cjk_search`;
        yield* sql`DROP TRIGGER orchestration_v2_message_search_thread_include`;
        yield* sql`DROP TRIGGER orchestration_v2_message_cjk_search_thread_include`;
        yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (180, 'SideChatSearch')`;
        yield* runMigrations({ toMigrationInclusive: 180 });
        assert.deepStrictEqual(
          (yield* sql`SELECT name FROM effect_sql_migrations WHERE migration_id = 180`).map(
            (row) => row.name,
          ),
          ["ScopedMessageSearchThreadTriggers"],
        );
        assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 180 }), []);
        const hits = sql`
        SELECT rowid FROM orchestration_v2_message_search WHERE orchestration_v2_message_search MATCH 'Rozpoznanie'
        UNION ALL
        SELECT rowid FROM orchestration_v2_message_cjk_search WHERE orchestration_v2_message_cjk_search MATCH '検索'
      `;
        assert.lengthOf(yield* hits, 2);
        yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at = ${now}`;
        assert.lengthOf(yield* hits, 0);
        yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at = NULL`;
        assert.lengthOf(yield* hits, 2);
      }),
    );
  },
);
