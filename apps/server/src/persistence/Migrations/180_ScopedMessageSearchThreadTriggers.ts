import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import {
  foldedMessageSearchText,
  indexedMessageCondition,
  recreateMessageSearchTriggers,
} from "../../orchestration-v2/messageSearchIndex.ts";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* recreateMessageSearchTriggers(sql);
  const indexes = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master WHERE type = 'table'
      AND name IN ('orchestration_v2_message_search', 'orchestration_v2_message_cjk_search')
  `;
  // Start with threads so only side chats need message lookups. Earlier migrations
  // use the current triggers, so a partially upgraded database may already have hits.
  const sideMessages = sql`
    FROM orchestration_v2_projection_threads AS threads
    CROSS JOIN orchestration_v2_projection_messages AS messages
    WHERE threads.deleted_at IS NULL AND threads.archived_at IS NULL
      AND CASE WHEN json_valid(threads.payload_json)
      THEN json_extract(threads.payload_json, '$.lineage.sideChat') END IS 1
      AND messages.thread_id = threads.thread_id
      AND ${indexedMessageCondition(sql)}
  `;
  for (const { name } of indexes) {
    if (name === "orchestration_v2_message_search") {
      yield* sql`
        INSERT OR REPLACE INTO orchestration_v2_message_search (rowid, text)
        SELECT messages.rowid, ${foldedMessageSearchText(sql)}
        ${sideMessages}
          AND json_extract(messages.payload_json, '$.text') IS NOT NULL
      `;
    } else {
      yield* sql`
        INSERT OR REPLACE INTO orchestration_v2_message_cjk_search (rowid, text)
        SELECT messages.rowid, messages.cjk_bigrams
        ${sideMessages}
          AND messages.cjk_bigrams IS NOT NULL
      `;
    }
  }
});
