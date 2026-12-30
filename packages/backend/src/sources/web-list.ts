// Web list pages: HTML with selectors, Markdown through Jina Reader, and dated changelog sections.
import * as cheerio from "cheerio";
import { marked } from "marked";
import { guardedFetch, languageHeaders, requireOk } from "../lib/http-fetch.ts";
import { boundedImageHtml, contentDocument, UnavailablePageError } from "../lib/page-content.ts";
import { fetchListing } from "./listing-fetch.ts";
import { identityKeyForUrl, normalizeUrl } from "../lib/url.ts";
import { collapseWhitespace, stripTags } from "../lib/text.ts";
import { articleDocument, isSignInRedirect, isSignInUrl, pagePublicationDate, pageRules, readableDocument, type ExtractedBody, type PageRules } from "../content/extract.ts";
import { parseIsolated } from "../content/page-parser.ts";
import { sanitizeBody } from "../content/sanitize.ts";
import { articleCover } from "../content/cover.ts";
import { JINA_PREFIX, jinaRead } from "../providers/jina.ts";
import { readPublicationDate, readRelativeDate, type PublicationDate } from "./dates.ts";
import { FetchError, type Candidate, type SourceRow } from "./types.ts";


/** A date rule names one element; unrelated tooltips must not hide its visible publication date. */
function elementDate(el: ReturnType<cheerio.CheerioAPI>, utcOffset?: string): PublicationDate {
  for (const value of [el.attr("datetime"), el.attr("content"), el.attr("title"), el.text()]) {
    const date = readPublicationDate(value, utcOffset);
    if (date.publishedAt) return date;
  }
  return readRelativeDate(el.text(), new Date(), utcOffset);
}

/** Prefix rules ignore the scheme: a Jina listing of an http:// address links its posts over http. */
const overHttps = (url: string) => url.replace(/^http:\/\//i, "https://");

export function allowed(url: string, source: SourceRow): boolean {
  const allow: string[] = (source.config.allowUrlPrefixes ?? []).map(overHttps);
  const deny: string[] = (source.config.denyUrlPrefixes ?? []).map(overHttps);
  const target = overHttps(url);
  if (deny.some((p) => target.startsWith(p))) return false;
  return allow.length === 0 || allow.some((p) => target.startsWith(p));
}

/** Query keys that page or filter a listing. Other keys name a post (WordPress /?p=123). */
const LISTING_PARAMS = /^(page|paged|cat|category|categories|tag|tags|label|labels|author|authors)$/i;

/** A link back to the listing page itself (skip links, in-page anchors such as #paper, #blog, ?page=2). */
function listingItself(url: string, listing: string): boolean {
  const bare = (s: string) => {
    const x = new URL(s);
    const query = new URL(normalizeUrl(s) ?? s).searchParams;
    for (const key of [...query.keys()]) if (LISTING_PARAMS.test(key)) query.delete(key);
    return `${x.host}${x.pathname.replace(/\/$/, "")}?${query}`;
  };
  return bare(url) === bare(listing);
}

/**
 * Navigation a listing links to but that is no post: the listing itself, sign-in and registration
 * pages, year archives, and taxonomy, author and pagination pages.
 */
function navigationLink(url: string, listing: string): boolean {
  if (listingItself(url, listing) || isSignInUrl(url)) return true;
  const u = new URL(url);
  return /\/(label|labels|tag|tags|category|categories|author|authors|page)(\/|$)/i.test(u.pathname) || /\/(19|20)\d{2}(\/\d{1,2})?\/?$/.test(u.pathname);
}

/** Absolute http(s) URL; a link to the listing's own https site keeps https. */
function absolute(href: string | undefined, base: string): string | null {
  if (!href) return null;
  try {
    const u = new URL(href, base);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    const b = new URL(base);
    if (u.protocol === "http:" && b.protocol === "https:" && u.host === b.host) u.protocol = "https:";
    return u.toString();
  } catch {
    return null;
  }
}

async function fetchListingText(source: SourceRow): Promise<{ text: string; viaJina: boolean; base: string }> {
  const url = String(source.config.url ?? "");
  if (!url) throw new FetchError("url missing");
  if (url.startsWith(JINA_PREFIX)) {
    const target = url.slice(JINA_PREFIX.length);
    // A listing parsed with selectors asks Jina for the rendered HTML (a site our resolver cannot reach
    // still gets its dates and titles from the markup); otherwise Jina's Markdown.
    const format = source.config.parseMode === "html" ? "html" : undefined;
    const page = await jinaRead(target, { purpose: "source_listing", subject: `source:${source.id}`, cacheToleranceSeconds: source.config.cacheToleranceSeconds, format, perRead: true });
    return { text: page.markdown, viaJina: true, base: source.config.baseUrl ?? target };
  }
  const res = requireOk(await fetchListing(url, { headers: { accept: "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8", ...languageHeaders(source.config.acceptLanguage) }, timeoutMs: 25_000 }));
  const text = res.text();
  contentDocument(text);
  return { text, viaJina: false, base: source.config.baseUrl ?? res.url };
}

/** A listing title that is no headline: a label that swallowed its summary, or a call to action. */
export const isCallToActionTitle = (title: string) => /^(read more|read the blog|learn more|continue reading|more|阅读全文|阅读更多|查看详情|了解更多)$/i.test(title.trim());
export const needsTitle = (title: string) => title.length > 100 || isCallToActionTitle(title);

/** Image destinations may contain balanced parentheses, including inside a linked card. */
function withoutImages(md: string): string {
  let text = "", copiedAt = 0;
  for (const match of md.matchAll(/!\[[^\]]*\]\(/g)) {
    if (match.index < copiedAt) continue;
    let depth = 1, end = match.index + match[0].length;
    for (; end < md.length && depth; end++) {
      if (md[end] === "\\") end++;
      else if (md[end] === "(") depth++;
      else if (md[end] === ")") depth--;
    }
    if (depth) continue;
    text += md.slice(copiedAt, match.index);
    copiedAt = end;
  }
  return text + md.slice(copiedAt);
}

export function fromMarkdown(md: string, base: string, source: SourceRow): Candidate[] {
  const seen = new Map<string, Candidate>();
  const out: Candidate[] = [];
  const listing = String(source.config.url ?? base).replace(JINA_PREFIX, "");
  // Card links wrap an image and the text, [![alt](img) ##### Title …](url "Title"): images go first so the
  // link text is plain; a bare image link is then left without a title and skipped, as are nav-length labels.
  const text = withoutImages(md);
  // Listings whose teasers link other articles in their prose ("capping a [chaotic three weeks](…)")
  // take only links that begin their line, after heading, list, quote or emphasis marks and image links.
  const startsLine = (at: number) =>
    /^[\s>#*+_|-]*(?:\d+[.)]\s*)?[\s*_]*$/.test(text.slice(text.lastIndexOf("\n", at - 1) + 1, at).replace(/\[\]\([^)]*\)/g, ""));
  for (const m of text.matchAll(/\[([^\]]{6,1000})\]\((https?:\/\/[^)\s]+|\/[^)\s]*)(?:\s+"([^"]*)")?\)/g)) {
    const url = absolute(m[2], base);
    if (!url || !allowed(url, source)) continue;
    const section = source.config.preserveUrlFragment === true && new URL(url).hash.length > 1 && listingItself(url, listing);
    if (!section && navigationLink(url, listing)) continue;
    if (source.config.linksStartLine === true && !startsLine(m.index!)) continue;
    const label = collapseWhitespace(m[1]!.replace(/[*_`#]/g, ""));
    // A title attribute the card text already contains is the clean title, without dates and blurbs.
    const attr = collapseWhitespace(m[3] ?? "");
    const title = attr.length >= 6 && label.includes(attr) ? attr : label;
    if (title.length < 6) continue;
    const previous = seen.get(url);
    if (previous) {
      if (needsTitle(previous.title) && !needsTitle(title)) previous.title = title;
      continue;
    }
    const candidate = { url, title };
    seen.set(url, candidate);
    out.push(candidate);
  }
  return out;
}

export function fromHtml(html: string, base: string, source: SourceRow): Candidate[] {
  const c = source.config;
  const $ = cheerio.load(boundedImageHtml(html));
  const out: Candidate[] = [];
  const seen = new Set<string>();
  const listing = String(c.url ?? base).replace(JINA_PREFIX, "");
  // Sections of the listing page are posts only for sources that keep fragments as identity.
  const sectionsArePosts = c.preserveUrlFragment === true;
  const itemSel: string | undefined = c.itemSelector;
  const nodes = itemSel ? $(itemSel).toArray() : $("a[href]").toArray();
  for (const node of nodes) {
    const el = $(node);
    const links = c.linkSelector ? (el.is(c.linkSelector) ? el : el.find(c.linkSelector)) : el.is("a") ? el : el.find("a[href]");
    for (const link of (c.multipleLinks === true ? links : links.first()).toArray()) {
      const linkEl = $(link);
      const url = absolute(linkEl.attr("href"), base);
      if (!url || seen.has(url) || !allowed(url, source)) continue;
      // A card or a nav link to the site's sign-in form is no post.
      if (isSignInUrl(url)) continue;
      if (!sectionsArePosts && listingItself(url, listing)) continue;
      const titleRoot = c.multipleLinks === true ? linkEl : el;
      const titleEl = c.titleSelector ? (titleRoot.is(c.titleSelector) ? titleRoot : titleRoot.find(c.titleSelector).first()) : linkEl;
      const title = collapseWhitespace(titleEl.text() || linkEl.attr("title") || "");
      if (!title) continue;
      let date: PublicationDate = { publishedAt: null, publicationTime: null };
      if (c.publishedAtSelector) {
        const dateEl = el.find(c.publishedAtSelector).first();
        date = elementDate(dateEl, c.publishedAtUtcOffset);
      }
      if (!date.publishedAt && c.publishedAtRegex) {
        const m = new RegExp(c.publishedAtRegex).exec($.html(el));
        date = readPublicationDate(m?.[1], c.publishedAtUtcOffset);
      }
      seen.add(url);
      out.push({ url, title, ...date });
    }
  }
  return out;
}

/** A changelog heading that is only a date, bare or after a short label: "时间: 2026-09-10", "时间：2024-05-17". */
const DATE_HEADING = /^(?:[^\d:：]{1,12}[:：])?\s*(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?$/;

/** The day a date heading names, at midnight in the source's offset (Date.parse would read "时间: …" in the host's zone). */
function headingDate(title: string, utcOffset = "+08:00"): PublicationDate | undefined {
  const m = DATE_HEADING.exec(title);
  if (!m) return undefined;
  return readPublicationDate(`${m[1]}/${m[2]}/${m[3]}`, utcOffset);
}

/** Intercom renders each date heading and paragraph in sibling blocks, with persistent heading IDs. */
function fromIntercomChangelog(html: string, base: string, source: SourceRow): Candidate[] {
  const $ = cheerio.load(boundedImageHtml(html));
  const out: Candidate[] = [];
  $("article .intercom-interblocks-subheading3:has(h3[id]), article .intercom-interblocks-subheading:has(h2[id])").each((_i, node) => {
    const block = $(node);
    const heading = block.find("h2[id], h3[id]").first();
    const date = readPublicationDate(heading.text(), source.config.publishedAtUtcOffset ?? "+00:00");
    if (!date.publishedAt) return;
    const parts: string[] = [];
    const titles: string[] = [];
    let next = block.next();
    while (next.length && !next.find("h2, h3").length) {
      parts.push($.html(next));
      const paragraph = next.find("p").first();
      const text = collapseWhitespace(paragraph.text());
      if (text && paragraph.children().length === 1 && paragraph.children().first().is("b, strong") && text === collapseWhitespace(paragraph.children().first().text())) titles.push(text);
      next = next.next();
    }
    const bodyHtml = sanitizeBody(parts.join(""), base);
    const bodyText = stripTags(bodyHtml);
    if (!bodyText.trim()) return;
    const url = new URL(base);
    url.hash = heading.attr("id")!;
    if (!allowed(url.toString(), source)) return;
    out.push({
      url: url.toString(), identityKey: identityKeyForUrl(url.toString(), { keepFragment: true })!,
      title: titles.join(" · ") || collapseWhitespace(heading.text()), ...date,
      bodyHtml, bodyText, bodyStatus: "ok",
    });
  });
  return out;
}

function fromDocusaurusChangelog(html: string, base: string, source: SourceRow): Candidate[] {
  const $ = cheerio.load(boundedImageHtml(html));
  const out: Candidate[] = [];
  const offset = source.config.publishedAtUtcOffset;
  // A date heading is no update itself: it dates the updates under it, up to the next h2.
  let sectionDate: PublicationDate | null = null;
  $("article h2[id], article h3[id], .markdown h2[id], .markdown h3[id]").each((_i, h) => {
    const head = $(h);
    const id = head.attr("id")!;
    const title = collapseWhitespace(head.text().replace(/​/g, "").replace(/#$/, ""));
    const date = headingDate(title, offset);
    if (date !== undefined) {
      sectionDate = date;
      return;
    }
    if (head.is("h2")) sectionDate = null;
    const parts: string[] = [];
    let n = head.next();
    while (n.length && !n.is("h2, h3")) {
      parts.push($.html(n));
      n = n.next();
    }
    const bodyHtml = sanitizeBody(parts.join(""), base);
    const url = `${base.replace(/#.*$/, "")}#${id}`;
    if (!allowed(url.replace(/#.*$/, ""), source)) return;
    out.push({
      url,
      identityKey: `url:${url}`,
      title,
      ...[readPublicationDate(title, offset), sectionDate, readPublicationDate(stripTags(bodyHtml).slice(0, 80), offset)].find(d => d?.publishedAt),
      bodyHtml,
      bodyText: stripTags(bodyHtml),
      bodyStatus: "ok",
    });
  });
  return out;
}

/** Markdown documentation keeps section addresses in explicit {% id="…" %} heading annotations. */
function fromMarkdownChangelog(markdown: string, base: string, source: SourceRow): Candidate[] {
  const tokens = marked.lexer(markdown);
  const out: Candidate[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const heading = tokens[i]!;
    if (heading.type !== "heading" || heading.depth !== 2) continue;
    const anchor = /\s+\{%\s*id="([\w-]+)"\s*%\}\s*$/.exec(heading.text);
    if (!anchor) continue;
    const title = heading.text.slice(0, anchor.index).trim();
    let end = i + 1;
    while (end < tokens.length) {
      const next = tokens[end]!;
      if (next.type === "heading" && next.depth <= 2) break;
      end++;
    }
    const url = `${base.replace(/#.*$/, "")}#${anchor[1]}`;
    if (!allowed(url, source)) continue;
    const bodyHtml = sanitizeBody(marked.parser(tokens.slice(i + 1, end), { async: false }), base);
    out.push({ url, title, ...readPublicationDate(title, source.config.publishedAtUtcOffset), bodyHtml, bodyText: stripTags(bodyHtml), bodyStatus: "ok" });
  }
  return out;
}

async function fetchScript(url: string): Promise<string> {
  return requireOk(await guardedFetch(url, { timeoutMs: 25_000 }), url).text();
}

/** A double-quoted string literal in minified script. */
const SCRIPT_STRING = String.raw`"(?:[^"\\]|\\.)*"`;
function scriptString(literal: string): string {
  try {
    return JSON.parse(literal.replace(/\\x([0-9a-f]{2})/gi, "\\u00$1").replace(/\\'/g, "'"));
  } catch {
    return literal.slice(1, -1);
  }
}

/**
 * mimo.xiaomi.com (config.adapter "mimo_home"). The homepage's post rows navigate by script: its HTML has
 * their titles but no links, so the generic parse found only the menu (MiMo Desktop, 简体中文, #paper).
 * The rows are a prop of the homepage's own chunk, `sectionTitle:"Blog", … blogs:[{title:"…",
 * link:"/blog/…", desc:"…"}, …]`; the site's route table names the chunks of path "/" and the runtime's
 * chunk map their files, both in the scripts the homepage loads. A homepage that no longer looks like
 * this fails the fetch instead of falling back to the menu.
 */
async function fromMimoHome(html: string, base: string, source: SourceRow): Promise<Candidate[]> {
  let routeChunks: string[] = [];
  let chunkFile: ((id: string) => string | null) | null = null;
  // Entry scripts come last; the libraries loaded before them hold neither table.
  const scripts = [...html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/gi)].map((m) => absolute(m[1], base)).filter((u) => u !== null);
  for (const src of scripts.reverse()) {
    if (routeChunks.length && chunkFile) break;
    const js = await fetchScript(src);
    const route = /\{path:"\/",[^{}]*\}/.exec(js)?.[0];
    if (route) routeChunks = [...route.matchAll(/\.e\("([^"]+)"\)/g)].map((m) => m[1]!);
    const map = /"(static\/js\/async\/)"\+\w+\+"\."\+\(?\{([^}]*)\}\)?\[\w+\]\+"\.js"/.exec(js);
    const publicPath = /\b\w+\.p="([^"]*)"/.exec(js)?.[1];
    if (map && publicPath !== undefined) {
      const names = new Map([...map[2]!.matchAll(/"?(\w+)"?:"(\w+)"/g)].map((m) => [m[1]!, m[2]!]));
      const root = new URL(publicPath, src);
      chunkFile = (id) => (names.has(id) ? new URL(`${map[1]}${id}.${names.get(id)}.js`, root).toString() : null);
    }
  }
  if (!routeChunks.length || !chunkFile) throw new FetchError("mimo_home: no route table or chunk map in the homepage scripts");
  const listing = String(source.config.url ?? base);
  // The page's own chunk is the last one its route loads.
  for (const id of routeChunks.reverse()) {
    const file = chunkFile(id);
    if (!file) continue;
    const js = await fetchScript(file);
    const at = js.indexOf('sectionTitle:"Blog"');
    if (at < 0) continue;
    const next = js.indexOf("sectionTitle:", at + 1);
    const section = js.slice(at, next < 0 ? undefined : next);
    const out: Candidate[] = [];
    for (const [row] of section.matchAll(new RegExp(String.raw`\{(?:[^{}"]|${SCRIPT_STRING})*\}`, "g"))) {
      const field = (name: string) => {
        const m = new RegExp(String.raw`\b${name}:(${SCRIPT_STRING})`).exec(row);
        return m ? collapseWhitespace(scriptString(m[1]!)) : "";
      };
      const url = absolute(field("link"), base);
      const title = field("title");
      if (!url || !title || out.some((c) => c.url === url) || !allowed(url, source) || listingItself(url, listing)) continue;
      const desc = field("desc");
      out.push({ url, title, excerpt: desc && desc !== title ? desc : null });
    }
    return out;
  }
  throw new FetchError("mimo_home: no Blog list in the homepage's chunks");
}

/**
 * CineHello's homepage links two public article renderings. /stream/ has a readable article but
 * only a month/day label; its stream_id names the same post's /morning/articles/ metadata, encoded
 * as base64url JSON in window._data. Read the published timestamp there, never infer its year.
 * No page scripts or embedded credentials are executed or used.
 */
async function fromCineHelloHome(html: string, base: string, source: SourceRow): Promise<Candidate[]> {
  const $ = cheerio.load(boundedImageHtml(html));
  const urls = new Set<string>();
  for (const el of $(".news-list a.title[href]").toArray()) {
    const href = absolute($(el).attr("href"), base);
    if (!href) continue;
    const url = new URL(href);
    if (url.origin !== new URL(base).origin || !/^\/(?:stream|morning\/articles)\/\d+$/.test(url.pathname) || !allowed(href, source)) continue;
    url.search = "";
    url.hash = "";
    urls.add(url.toString());
  }
  const out: Candidate[] = [];
  for (const url of urls) {
    let page = await fetchScript(url);
    let id = /\/morning\/articles\/(\d+)$/.exec(url)?.[1];
    if (!id) {
      id = /\bvar\s+stream_id\s*=\s*(\d+)\s*;/.exec(page)?.[1];
      if (!id) throw new FetchError("cinehello_home: no public article id");
      page = await fetchScript(new URL(`/morning/articles/${id}`, base).toString());
    }
    const encoded = /window\._data\s*=\s*['"]([A-Za-z0-9+/_=-]+)['"]\s*;/.exec(page)?.[1];
    if (!encoded) throw new FetchError("cinehello_home: no public article metadata");
    let post: Record<string, unknown>;
    try { post = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")).post; }
    catch { throw new FetchError("cinehello_home: invalid public article metadata"); }
    if (!post || String(post.id) !== id) throw new FetchError("cinehello_home: article id mismatch");
    if (post.status !== "final" || post.access_modifier !== "all_public") continue;
    const title = typeof post.title === "string" ? collapseWhitespace(post.title) : "";
    // Require an exact timestamp with a zone, rather than parse a partial date in this rendering.
    const stamp = typeof post.created_at === "string" ? post.created_at : "";
    const date = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(stamp) && Number.isFinite(Date.parse(stamp)) ? readPublicationDate(stamp) : null;
    if (!title || !date?.publishedAt) throw new FetchError("cinehello_home: missing title or publication date");
    out.push({ url, title, ...date });
  }
  return out;
}

export async function fetchWebList(source: SourceRow): Promise<Candidate[]> {
  const { text, viaJina, base } = await fetchListingText(source);
  const mode = source.config.adapter ?? source.config.parseMode ?? (viaJina ? "markdown" : "html");
  let out: Candidate[];
  if (mode === "cinehello_home") out = await fromCineHelloHome(text, base, source);
  else if (mode === "mimo_home") out = await fromMimoHome(text, base, source);
  else if (mode === "markdown") out = fromMarkdown(text, base, source);
  else if (mode === "docusaurus_changelog") out = fromDocusaurusChangelog(text, base, source);
  else if (mode === "markdown_changelog") out = fromMarkdownChangelog(text, base, source);
  else if (mode === "intercom_changelog") out = fromIntercomChangelog(text, base, source);
  else out = fromHtml(text, base, source);
  if (out.length === 0) throw new FetchError(`no items matched (${mode})`);
  return out;
}

export interface DetailNeed {
  date: boolean;
  title: boolean;
  summary: boolean;
  /** Reuse HTML already needed for metadata; never fetch a page just for this hint. */
  body?: boolean;
}

/**
 * What a listing's detail pages add (config.detail): the date, title and summary its rules find. Each
 * rule reads the rendering it was written for. For a listing read through Jina, regexes match Jina's
 * text ("Published Time: …", "# Heading"), so that paid rendering is bought only when such a rule is
 * needed; selectors and page metadata read the page's own HTML.
 */
export async function fetchDetail(url: string, source: SourceRow, need: DetailNeed): Promise<DetailResult> {
  const d = source.config.detail ?? {};
  const jinaListing = String(source.config.url ?? "").startsWith(JINA_PREFIX);
  const dateInJina = need.date && jinaListing && !!d.publishedAtRegex;
  const titleInJina = need.title && jinaListing && !!d.titleRegex;
  const jina = dateInJina || titleInJina ? (await jinaRead(url, { purpose: "source_detail", subject: `source:${source.id}` })).raw : null;
  const detail = { d, need, dateInJina, titleInJina, jina, rules: pageRules(source.config) };
  if ((need.date && !dateInJina) || (need.title && !titleInJina) || need.summary) {
    // The rules read a page's head and byline. A page past the size limit (a long paper with inline
    // figures) is read up to it rather than failing on every run; a body cut there is not kept.
    const res = requireOk(await guardedFetch(url, { headers: languageHeaders(source.config.acceptLanguage), timeoutMs: 20_000, truncate: true }), "detail");
    // A sign-in form is no detail page: its title, date and text are not the post's.
    if (isSignInRedirect(url, res.url)) throw new UnavailablePageError("redirected to a sign-in form");
    const type = res.headers.get("content-type") ?? "";
    const result = await parseIsolated(res.body, { ...detail, format: "detail", url: res.url, type, whole: !res.truncated && /html/.test(type) });
    // The cover lookup uses the store, which only the parent has access to.
    if (result.body) result.body.cover = await articleCover(result.body.cover ?? null, url, res.url);
    return result;
  }
  return parseDetail(null, { ...detail, url, whole: false });
}

export type DetailResult = PublicationDate & { title: string | null; summary: string | null; body: ExtractedBody | null };
export interface DetailInput {
  url: string;
  whole: boolean;
  need: DetailNeed;
  d: SourceRow["config"];
  rules: PageRules;
  dateInJina: boolean;
  titleInJina: boolean;
  jina: string | null;
}

export function parseDetail(html: string | null, input: DetailInput): DetailResult {
  const { need, d, dateInJina, titleInJina, jina, rules } = input;
  const offset = rules.utcOffset;
  const page = html === null ? null : articleDocument(html);
  // A truncated paper may end with megabytes of a single text node. Only its metadata is
  // needed. htmlparser2 reads the fragment without parse5's per-character text allocations.
  const $ = html === null ? null : cheerio.load(page?.reduced ? page.document.toString() : html,
    input.whole ? null : { xml: { xmlMode: false } });

  let date: PublicationDate = { publishedAt: null, publicationTime: null };
  if (need.date) {
    // The source's rule first. An authoritative rule is the only source of the date: when its byline is
    // missing, no other timestamp on the page (an update time, a related post) stands in for it.
    const dateText = dateInJina ? jina : html;
    if ($ && !dateInJina && d.publishedAtSelector) date = elementDate($(d.publishedAtSelector).first(), offset);
    if (!date.publishedAt && d.publishedAtRegex && dateText !== null) date = readPublicationDate(new RegExp(d.publishedAtRegex).exec(dateText)?.[1], offset);
    const authoritative = d.publishedAtAuthoritative === true && !!(d.publishedAtSelector || d.publishedAtRegex);
    if (!date.publishedAt && page && !authoritative) date = pagePublicationDate(page.document, offset);
  }

  let title: string | null = null;
  if (need.title) {
    const titleText = titleInJina ? jina : html;
    if (d.titleRegex && titleText !== null) title = collapseWhitespace(new RegExp(d.titleRegex, "m").exec(titleText)?.[1] ?? "") || null;
    else if (d.titleSelector && $) title = collapseWhitespace($(d.titleSelector).first().text()) || null;
  }

  let summary: string | null = null;
  if (need.summary && $) {
    const el = $(d.summarySelector).first();
    summary = collapseWhitespace(el.attr("content") ?? el.text()) || null;
  }

  // The body last, from the same document: Readability changes what it reads.
  let body: ExtractedBody | null = null;
  if (need.body && page && input.whole && !d.bodyUrlSuffix) {
    try { body = readableDocument(page.document, input.url, rules); }
    catch { /* A failed extraction must not discard the detail metadata. */ }
  }
  return { ...date, title, summary, body };
}
