import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { after, test } from "node:test";
import { buildApp } from "../apps/api/src/app.ts";
import { closeDb } from "@aihot/backend/db";

after(closeDb);
test("the health endpoint identifies the packaged release even with an old deployment label", async () => {
  const previous = process.env.AIHOT_RELEASE;
  process.env.AIHOT_RELEASE = "old-deployment";
  const app = await buildApp();
  try {
    const response = await app.inject("/api/health");
    assert.equal(response.statusCode, 200);
    assert.equal(response.json().release, "v" + readFileSync(new URL("../VERSION", import.meta.url), "utf8").trim());
  } finally {
    if (previous === undefined) delete process.env.AIHOT_RELEASE;
    else process.env.AIHOT_RELEASE = previous;
    await app.close();
  }
});

test("Oracle acceptance requires this worker's heartbeat and a newly committed live score", () => {
  const check = readFileSync(new URL("../deploy/oracle/worker-status.sql", import.meta.url), "utf8");
  const steps = [
    `CREATE TEMP TABLE settings AS SELECT key,value,updated_at FROM public.settings WITH NO DATA;
     CREATE TEMP TABLE articles AS SELECT id,revision,processing_state,created_at FROM public.articles WITH NO DATA;
     CREATE TEMP TABLE analyses AS SELECT article_id,input_revision,origin,score,receipt_ids,created_at FROM public.analyses WITH NO DATA;
     CREATE TEMP TABLE receipts AS SELECT id,purpose,status FROM public.receipts WITH NO DATA;
     CREATE TEMP TABLE receipt_attempts AS SELECT receipt_id,origin,status,started_at FROM public.receipt_attempts WITH NO DATA;`,
    `INSERT INTO settings VALUES ('heartbeat.worker',
       jsonb_build_object('host','worker','release','v1','startedAt',now()-interval '1 day'),now());`,
    `UPDATE settings SET value=value || jsonb_build_object('startedAt',now(),'host','other');`,
    `UPDATE settings SET value=value || '{"host":"worker"}', updated_at=now()-interval '3 minutes';`,
    `UPDATE settings SET updated_at=now(), value=value || '{"release":"old"}';`,
    `UPDATE settings SET value=value || '{"release":"v1"}';`,
    "INSERT INTO articles VALUES ('old',1,'failed',now()-interval '35 days');",
    "UPDATE articles SET created_at=now() WHERE id='old';",
    "DELETE FROM articles; INSERT INTO articles VALUES ('a',1,'new',now());",
    `INSERT INTO analyses VALUES ('a',1,'model',0,ARRAY[1],now());
     INSERT INTO receipts VALUES (1,'prefilter_article','completed');
     INSERT INTO receipt_attempts VALUES (1,'live','received',now());`,
    "UPDATE receipts SET purpose='score_article'; UPDATE receipt_attempts SET started_at=now()-interval '1 day';",
    "UPDATE receipt_attempts SET started_at=now(), status='unknown';",
    "UPDATE receipt_attempts SET status='received'; UPDATE articles SET revision=2;",
    "UPDATE analyses SET input_revision=2; UPDATE receipt_attempts SET origin='replay';",
    "UPDATE receipt_attempts SET origin='live'; UPDATE receipts SET status='failed';",
    "UPDATE receipts SET status='completed';",
  ];
  const result = spawnSync("psql", [process.env.DATABASE_URL!, "-XqAt", "-v", "ON_ERROR_STOP=1",
    "-v", "host=worker", "-v", "release=v1", "-v", "models=true"], {
    input: "SELECT now()-interval '10 minutes' AS started \\gset\n"
      + steps.map(s => s + "\n" + check).join("\n") + "\n\\set models false\n" + check,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr || result.error?.message || "psql failed");
  const rows = result.stdout.trim().split("\n");
  assert.deepEqual(rows, ["starting", "starting", "starting", "starting", "starting", "idle",
    "idle_with_failures", "waiting",
    "waiting", "waiting", "waiting", "waiting", "waiting", "waiting", "waiting", "scored", "disabled"]);
});
