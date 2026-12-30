// Free listing reads: one retry for transient transport/upstream failures within the original deadline.
import { setTimeout } from "node:timers/promises";
import { guardedFetch, HttpStatusError, type GuardedFetchOptions, type GuardedResponse } from "../lib/http-fetch.ts";

const RETRY_DELAY_MS = 1000;
const TRANSIENT_CODES = new Set(["ECONNRESET", "EPIPE", "ETIMEDOUT", "EAI_AGAIN", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"]);

function transientTransport(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === "TimeoutError" || TRANSIENT_CODES.has((error as NodeJS.ErrnoException).code ?? "")) return true;
  if (error instanceof AggregateError) return error.errors.length > 0 && error.errors.every(transientTransport);
  return transientTransport(error.cause);
}

function youtubeChannel(input: string): string | null {
  const url = new URL(input);
  const [id, duplicate] = url.searchParams.getAll("channel_id");
  return ["https://youtube.com", "https://www.youtube.com"].includes(url.origin)
    && url.pathname === "/feeds/videos.xml" && id && /^UC[\w-]{22}$/.test(id) && duplicate === undefined ? id : null;
}

/** Let the scheduler retry a temporarily unavailable channel without tying up a worker slot. */
export class YouTubeFeedUnavailable extends HttpStatusError {
  readonly retryAfterMinutes: number;
  constructor(value: string | null) {
    super(503, "HTTP 503");
    const header = value?.trim() ?? "";
    const seconds = /^\d+$/.test(header) ? Number(header)
      : header.endsWith(" GMT") ? (Date.parse(header) - Date.now()) / 1000 : 0;
    // Bound untrusted input so a malformed header cannot disable the source indefinitely.
    this.retryAfterMinutes = Math.min(24 * 60, Math.max(0, Math.ceil(seconds / 60) || 0));
  }
}

export async function fetchListing(input: string, opts: GuardedFetchOptions = {}): Promise<GuardedResponse> {
  const repeatable = (opts.method ?? "GET").toUpperCase() === "GET" && opts.body === undefined;
  const deadline = Date.now() + (opts.timeoutMs ?? 20_000);
  for (let attempt = 0; ; attempt++) {
    const canRetry = () => repeatable && attempt === 0 && deadline - Date.now() > RETRY_DELAY_MS;
    try {
      // Listing addresses come from the source configuration, so a listed private feed host may serve them.
      const res = await guardedFetch(input, { ...opts, privateFeedHost: true, timeoutMs: Math.max(1, deadline - Date.now()) });
      const channel = repeatable && (res.status === 503 || res.status === 404) && youtubeChannel(input);
      const sameChannel = channel && channel === youtubeChannel(res.url);
      if (sameChannel && res.status === 503) throw new YouTubeFeedUnavailable(res.headers.get("retry-after"));
      // YouTube also intermittently returns 404. Ordinary missing URLs stay errors.
      if (!canRetry() || !([500, 502, 503, 504].includes(res.status) || res.status === 404 && sameChannel)) return res;
    } catch (error) {
      if (!canRetry() || !transientTransport(error)) throw error;
    }
    await setTimeout(RETRY_DELAY_MS);
  }
}
