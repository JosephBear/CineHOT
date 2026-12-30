// Fatal V8 errors cannot be caught in the worker. Send raw bytes (never a DOM) to one short-lived
// parser at a time, even when several extraction and source queues are fetching concurrently.
import { execFile } from "node:child_process";
import { buffer } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { UnavailablePageError } from "../lib/page-content.ts";
import { shutdownSignal } from "../lib/shutdown.ts";
import type { ExtractedBody, PageRules } from "./extract.ts";
import type { DetailInput, DetailResult } from "../sources/web-list.ts";

type BodyJob = { format: "html" | "text" | "markdown"; type: string; url: string; rules: PageRules };
type DetailJob = DetailInput & { format: "detail"; type: string };
type Result = ExtractedBody | DetailResult | null;
const MAX_RESULT = 2 * 1024 * 1024;
export class PageParserError extends Error {}

let idle = Promise.resolve();
export function parseIsolated(bytes: Buffer, job: BodyJob): Promise<ExtractedBody | null>;
export function parseIsolated(bytes: Buffer, job: DetailJob): Promise<DetailResult>;
export function parseIsolated(bytes: Buffer, job: BodyJob | DetailJob): Promise<Result> {
  const next = idle.then(() => run(bytes, job));
  idle = next.then(() => {}, () => {});
  return next;
}

function run(bytes: Buffer, job: BodyJob | DetailJob): Promise<Result> {
  return new Promise((resolve, reject) => {
    shutdownSignal.signal.throwIfAborted();
    // No inherited NODE_OPTIONS, service credentials, page text on the command line or core files.
    const child = execFile("/bin/sh", ["-c", 'ulimit -c 0 && exec "$@"', "parser", process.execPath,
      "--max-old-space-size=112", fileURLToPath(import.meta.url)], {
      env: { AIHOT_CREDENTIALS_DIR: "/nonexistent-parser-credentials" },
      timeout: 15_000, killSignal: "SIGKILL", maxBuffer: MAX_RESULT, encoding: "utf8",
    }, (error, stdout) => {
      shutdownSignal.signal.removeEventListener("abort", stop);
      // execFile errors may contain stderr and the page. Only report a signal or exit code.
      if (error) return reject(new PageParserError(`page parser stopped (${error.signal ?? error.code})`));
      try {
        const reply = JSON.parse(stdout, (key, value) => key === "publishedAt" && value ? new Date(value) : value);
        if (reply.unavailable) return reject(new UnavailablePageError("detail unavailable"));
        resolve(reply.result);
      } catch {
        reject(new PageParserError("invalid page parser response"));
      }
    });
    const stop = () => child.kill("SIGKILL");
    shutdownSignal.signal.addEventListener("abort", stop, { once: true });
    // An early child exit can break the pipe. Its exit status is handled above.
    child.stdin?.on("error", () => {});
    child.stdin?.write(JSON.stringify(job) + "\n");
    child.stdin?.end(bytes);
  });
}

// Finish module initialization before importing the extractors (they also use parseIsolated).
if (import.meta.main) void main();

async function main() {
  const { decodeBody } = await import("../lib/http-fetch.ts");
  const input = await buffer(process.stdin);
  const split = input.indexOf(10);
  const job: BodyJob | DetailJob = JSON.parse(input.toString("utf8", 0, split));
  const text = decodeBody(input.subarray(split + 1), job.type);
  try {
    const result = job.format === "detail"
      ? (await import("../sources/web-list.ts")).parseDetail(text, job)
      : (await import("./extract.ts")).parseBody(text, job.format, job.url, job.rules);
    const output = JSON.stringify({ result });
    // Never return a truncated body as a complete article.
    if (Buffer.byteLength(output) <= MAX_RESULT) process.stdout.write(output);
    else if (job.format === "detail") process.stdout.write(JSON.stringify({ result: { ...result, body: null } }));
    else process.stdout.write('{"result":null}');
  } catch (error) {
    if (!(error instanceof UnavailablePageError)) throw error;
    process.stdout.write('{"unavailable":true}');
  }
}
