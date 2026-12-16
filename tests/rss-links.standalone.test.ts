// Atom entry publication and update times stay separate; link bases follow the fetched document URL,
// for RSS items too (Baidu's ERNIE blog feed gives site-relative item links).
import assert from "node:assert/strict";
import http from "node:http";
import { after, test } from "node:test";
import { config } from "@aihot/backend/config";
import { fetchRss, parseRss } from "@aihot/backend/sources/rss";
import { pageFetchable } from "@aihot/backend/content/extract";

const indexUrl = "https://news.google.com/rss/search?q=site:www.studio.example/news/+when:3d";
const article = "https://news.google.com/rss/articles/123?oc=5";
const indexedItem = (publisher: string, link = article, date = "Mon, 14 Dec 2026 12:20:00 GMT") =>
  `<item><title>Behind the scenes</title><link>${link}</link><source url="${publisher}">Studio</source><pubDate>${date}</pubDate>
   <description>Index excerpt</description><content:encoded>${"Unverified text ".repeat(40)}</content:encoded></item>`;
function readIndex(items: string, responseUrl = indexUrl) {
  return parseRss({ config: { feedUrl: indexUrl, summaryIsBody: true }, participation_mode: "editorial" } as never,
    `<rss><channel><title>Studio</title>${items}</channel></rss>`, responseUrl);
}

test("single-site indexes verify attribution, date and article URL, and never turn index copy into a body", () => {
  const good = "https://studio.example";
  const result = readIndex(indexedItem(good) + indexedItem("https://studio.example.invalid")
    + indexedItem("") + indexedItem("https://studio.example@elsewhere.example")
    + indexedItem(good, "https://news.google.com/search") + indexedItem(good, "https://other.example/rss/articles/abc")
    + indexedItem(good, article, "unknown"));
  assert.equal(result.length, 1);
  assert.equal(result[0]!.publishedAt?.toISOString(), "2026-12-14T12:20:00.000Z");
  assert.equal(result[0]!.bodyStatus, "unconfirmed");
  assert.equal(result[0]!.bodyText, null);
  assert.equal(result[0]!.excerpt, "Index excerpt");
  assert.equal(pageFetchable(article, "rss"), false);
  assert.equal(pageFetchable("https://studio.example/rss/articles/123", "rss"), true);
});
test("unexpected index redirects and total attribution failure surface a feed error, empty editions stay valid", () => {
  assert.deepEqual(readIndex(""), []);
  assert.throws(() => readIndex(indexedItem("https://unrelated.example")), /publisher/i);
  assert.throws(() => readIndex(indexedItem("https://studio.example"), "https://studio.example/feed"), /index/i);
});

const entry = (links: string, base = "") => `<entry${base}><id>urn:test:entry</id><title>Research update</title><updated>2026-10-01T00:00:00Z</updated>${links}</entry>`;
const feed = (entries: string, base = "") => `<feed xmlns="http://www.w3.org/2005/Atom"${base}><id>urn:test:feed</id><title>News</title><updated>2026-10-01T00:00:00Z</updated><author><name>Publisher</name></author>${entries}</feed>`;
const pages: Record<string, string> = {
  "/feed-base": feed(entry('<link href="article-1"/>'), ' xml:base="https://publisher.example/news/"'),
  "/entry-base": feed(entry('<link href="article-1"/>', ' xml:base="https://publisher.example/stories/"'), ' xml:base="https://feed.example/"'),
  "/link-base": feed(entry('<link xml:base="https://publisher.example/articles/" href="article-1"/>')),
  "/news/inherited.xml": feed(entry('<link xml:base="../articles/" href="article-1"/>', ' xml:base="stories/"'), ' xml:base="../publisher/"'),
  "/news/feed.xml": feed(entry('<link href="article-1"/>')),
  "/absolute": feed(entry('<link rel="self" href="entry.xml"/><link rel="alternate" href="https://publisher.example/article-1"/>'), ' xml:base="https://feed.example/"'),
  "/fallback": feed(entry('<link rel="related" href="article-1"/>')),
  "/missing": feed(entry("") + entry('<link rel="alternate"/>')),
  "/dates": feed(entry('<link href="undated"/>') + entry('<link href="published"/><published>2020-02-15T00:00:00Z</published>') + entry('<link href="invalid"/><published>unknown</published>')),
  "/rss/feed.xml": `<rss version="2.0"><channel><title>Blog</title><item><title>Release notes</title><link>/blog/zh/posts/release/</link></item><item><title>Elsewhere</title><link>https://publisher.example/post</link></item></channel></rss>`,
  "/fragments": feed(entry('<link href="notes#first"/>') + entry('<link href="notes#second"/>'), ' xml:base="https://publisher.example/"'),
};
const server = http.createServer((req, res) => {
  if (req.url === "/old/feed.xml" || req.url === "/old/rss.xml") {
    res.writeHead(302, { location: req.url === "/old/rss.xml" ? "/rss/feed.xml" : "/news/feed.xml" });
    return res.end();
  }
  res.setHeader("content-type", "application/atom+xml");
  res.end(pages[req.url!] ?? "");
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const root = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
const previousPrivateFetch = config.allowPrivateNetworkFetch;
config.allowPrivateNetworkFetch = true;
after(async () => {
  config.allowPrivateNetworkFetch = previousPrivateFetch;
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function read(path: string) {
  return (await fetchRss({ config: { feedUrl: root + path }, participation_mode: "editorial" } as never)).candidates;
}

test("Atom article links honor absolute xml:base on feed, entry and link", async () => {
  for (const [path, expected] of [
    ["/feed-base", "https://publisher.example/news/article-1"],
    ["/entry-base", "https://publisher.example/stories/article-1"],
    ["/link-base", "https://publisher.example/articles/article-1"],
  ]) assert.equal((await read(path!))[0]!.url, expected);
});

test("relative xml:base values compose through feed, entry and link", async () => {
  assert.equal((await read("/news/inherited.xml"))[0]!.url, root + "/publisher/articles/article-1");
});

test("relative Atom links use the final document URL after redirects", async () => {
  assert.equal((await read("/old/feed.xml"))[0]!.url, root + "/news/article-1");
});

test("relative RSS item links resolve against the final document URL; absolute ones are kept", async () => {
  assert.deepEqual((await read("/old/rss.xml")).map((item) => item.url), [root + "/blog/zh/posts/release/", "https://publisher.example/post"]);
});

test("absolute alternate links and the first-link fallback keep working", async () => {
  assert.equal((await read("/absolute"))[0]!.url, "https://publisher.example/article-1");
  assert.equal((await read("/fallback"))[0]!.url, root + "/article-1");
  assert.deepEqual(await read("/missing"), []);
});

test("resolved Atom article URLs keep their fragments, which sources of page sections use as identity", async () => {
  const items = await read("/fragments");
  assert.deepEqual(items.map((item) => item.url), ["https://publisher.example/notes#first", "https://publisher.example/notes#second"]);
});

// An edited Atom entry may have no publication time. Using updated can admit an old post as news.
test("Atom update time never substitutes for missing or malformed publication time", async () => {
  const [unknown, published, invalid] = await read("/dates");
  assert.equal(unknown!.publishedAt, null);
  assert.equal(invalid!.publishedAt, null);
  assert.equal(published!.publishedAt?.toISOString(), "2020-02-15T00:00:00.000Z");
  for (const item of [unknown, published, invalid]) {
    assert.equal(item!.sourceUpdatedAt?.toISOString(), "2026-10-01T00:00:00.000Z");
  }
});
