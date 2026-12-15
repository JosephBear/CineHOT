// The standalone harness points PostgreSQL at an unreachable address. The monitor cannot
// depend on it, even while handling a simulated DB failure or a lost email receipt.
import { stub } from "./setup.ts";
import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const start = Date.UTC(2026, 7, 1);
const at = (minute: number) => start + minute * 60_000;
const scratch = mkdtempSync(path.join(tmpdir(), "probe-"));
let mode = "ok";
const paths: string[] = [];
const server = createServer((req, res) => {
  paths.push(req.url!);
  if (mode === "offline") return req.socket.destroy();
  if (req.url === "/") {
    res.setHeader("content-type", "text/html");
    return res.end("<html>CineHOT</html>");
  }
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(req.url === "/api/health" ? { ok: true, db: mode, error: "unsafe detail" } :
    { items: [{ discoveredAt: "2025-01-01", title: "unsafe detail" }] }));
});
await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
const origin = "http://127.0.0.1:" + (server.address() as { port: number }).port;
const messages: { id: string; subject: string; text: string }[] = [];
const relay = await stub((_hit, req) => {
  messages.push(JSON.parse(req.body));
  return { accepted: true };
});
let env: NodeJS.ProcessEnv;
beforeEach(() => {
  const dir = mkdtempSync(path.join(scratch, "state-"));
  env = { PROBE_ENABLED: "true", PROBE_URL: origin, PROBE_DB: path.join(dir, "probe.sqlite"),
    PROBE_HEARTBEAT_FILE: path.join(dir, "last"), ALERT_MAIL_URL: relay.url,
    ALERT_MAIL_TOKEN: "secret", ALERT_MAIL_TO: "ops@example.test", ALERT_MAIL_ENABLED: "true" };
  mode = "ok";
  paths.length = 0;
  messages.length = 0;
});
after(async () => {
  server.close();
  await relay.close();
  rmSync(scratch, { recursive: true, force: true });
});

test("the unattended entry point does nothing until specifically enabled", async () => {
  const result = await promisify(execFile)(process.execPath, ["deploy/probe/run.ts", "check"], { env: { ...env, PROBE_ENABLED: "" } });
  assert.match(result.stdout, /disabled/);
  assert.equal(paths.length, 0);
});

test("external monitor survives network and database outages, reports only sustained failure and recovery across restarts", async () => {
  const { runProbe } = await import("../deploy/probe/run.ts");
  const round = (minute: number) => runProbe(env, ["check"], at(minute));
  mode = "offline";
  await round(0);
  await round(0);
  assert.equal(messages.length, 0);
  mode = "error";
  await round(5);
  assert.equal(messages.length, 1);
  assert.match(messages[0].text, /健康/);
  mode = "ok";
  await round(10);
  mode = "offline";
  await round(15);
  mode = "ok";
  await round(20);
  assert.equal(messages.length, 1);
  await round(25);
  await round(30);
  assert.equal(messages.length, 2);
  assert.match(messages[1].text, /持续 25 分钟/);
  assert.doesNotMatch(JSON.stringify(messages.map(m => m.text)), /secret|unsafe|example\.test/);
  assert.deepEqual([...new Set(paths)].sort(), ["/", "/api/health", "/api/v1/items?mode=all&limit=1"]);
  mode = "offline";
  await round(35);
  await round(40);
  assert.equal(new Set(messages.map(m => m.id)).size, 3);
});

test("the independent watcher notices a missing heartbeat and reports recovery without contacting the site", async () => {
  const { runProbe } = await import("../deploy/probe/run.ts");
  const watcher = { ...env, PROBE_DB: env.PROBE_DB + ".independent" };
  await runProbe(env, ["check"], at(0));
  paths.length = 0;
  await runProbe(watcher, ["watch"], at(11));
  assert.equal(messages.length, 0);
  for (const m of [12, 20]) await runProbe(watcher, ["watch"], at(m));
  assert.equal(messages.length, 1);
  assert.match(messages[0].subject, /探测/);
  assert.equal(paths.length, 0);
  await runProbe(env, ["check"], at(25));
  await runProbe(watcher, ["watch"], at(26));
  assert.match(messages[1].subject, /恢复/);
});

test("a lost mail response is never treated as a rejection, including after process restart", async t => {
  const { runProbe } = await import("../deploy/probe/run.ts");
  const real = globalThis.fetch;
  let lost = true;
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    const res = await real(url, init);
    if (String(url).startsWith(relay.url) && lost) {
      lost = false;
      throw new DOMException("private error", "TimeoutError");
    }
    return res;
  });
  mode = "offline";
  for (const m of [0, 5, 10, 15, 20]) await runProbe(env, ["check"], at(m));
  assert.equal(messages.length, 1);
  const status = await runProbe(env, ["status"], at(20));
  assert.match(JSON.stringify(status), /unknown/);
  assert.doesNotMatch(JSON.stringify(status), /private|secret|example\.test/);
  await runProbe(env, ["reconcile", messages[0].id, "sent", "provider_checked"], at(21));
  mode = "ok";
  for (const m of [25, 30, 35]) await runProbe(env, ["check"], at(m));
  assert.equal(messages.length, 2);
  assert.match(messages[1].subject, /恢复/);
});

test("an outage wholly inside a maintenance window creates no stray recovery", async () => {
  const { runProbe } = await import("../deploy/probe/run.ts");
  await runProbe(env, ["maintenance", new Date(at(20)).toISOString(), "upgrade"], at(0));
  mode = "offline";
  for (const m of [0, 5]) await runProbe(env, ["check"], at(m));
  mode = "ok";
  for (const m of [10, 15, 20]) await runProbe(env, ["check"], at(m));
  assert.equal(messages.length, 0);
  mode = "offline";
  for (const m of [25, 30]) await runProbe(env, ["check"], at(m));
  assert.equal(messages.length, 1);
});

test("a tentative or confirmed new outage never receives a recovery from the preceding maintenance window", async () => {
  const { runProbe } = await import("../deploy/probe/run.ts");
  const round = (m: number) => runProbe(env, ["check"], at(m));
  mode = "offline";
  await round(0);
  await round(5);
  await runProbe(env, ["maintenance", new Date(at(20)).toISOString(), "upgrade"], at(6));
  mode = "ok";
  await round(10);
  await round(15);
  mode = "offline";
  await round(20);
  assert.equal(messages.length, 1, "there is no healthy sample to release a recovery");
  await round(25);
  assert.equal(messages.length, 2);
  assert.ok(messages.every(m => m.subject.includes("故障")));
  mode = "ok";
  await round(30);
  await round(35);
  assert.equal(messages.length, 3);
  assert.match(messages[2].subject, /恢复/);
});
