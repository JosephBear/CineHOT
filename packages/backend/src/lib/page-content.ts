// HTTP 200 can be a publisher's error page, including behind a paid browser renderer.
import { parseHTML } from "linkedom";
import { collapseWhitespace, stripTags } from "./text.ts";

export class UnavailablePageError extends Error {
  constructor(reason: string) { super(`Unavailable page: ${reason}`); }
}

/** Match page-level error labels and observed interstitial templates, never keywords in prose. */
export function assertPageContent(title: string, text: string): void {
  const label = collapseWhitespace(title).split(/\s+[|—–-]\s+/)[0]!;
  if (/^(?:(?:error\s*)?(?:401|403|404|410|429|500|502|503|504)(?:\s*:?\s*(?:page )?(?:not found|forbidden|unauthorized|gone|too many requests|internal server error|bad gateway|service unavailable|gateway time-?out))?|(?:page )?not found|access denied|just a moment\.{0,3}|attention required!?|security verification)$/i.test(label)) {
    throw new UnavailablePageError(title);
  }
  const lead = collapseWhitespace(text);
  if (/^(?:[\w.-]+\s+)?Performing security verification This website uses a security service to protect against malicious bots\./i.test(lead)
    || /^We couldn't find the page you were looking for\. This is either because:/i.test(lead)) {
    throw new UnavailablePageError("error or security interstitial instead of content");
  }
}

/** Enough of the page's opening text for the interstitial templates above. */
const LEAD_CHARS = 1000;

type PageNode = { nodeType: number; nodeValue: string | null; localName?: string; childNodes: ArrayLike<PageNode> };

/** The text a page opens with, read from its tree: element boundaries separate words; scripts and styles are no text. */
function leadText(node: PageNode, out: string[], length = { chars: 0 }): void {
  for (const child of Array.from(node.childNodes)) {
    if (length.chars >= LEAD_CHARS) break;
    if (child.nodeType === 3) {
      out.push((child.nodeValue ?? "").slice(0, LEAD_CHARS - length.chars));
      length.chars += child.nodeValue?.length ?? 0;
    } else if (child.nodeType === 1 && !["script", "style", "noscript", "template"].includes(child.localName ?? "")) {
      out.push(" ");
      leadText(child, out, length);
      out.push(" ");
    }
  }
}

/** The page, parsed once, after its title, main heading and opening text passed the boundary check. */
export function contentDocument(html: string) {
  const { document } = parseHTML(html);
  const body = document.querySelector("body");
  const lead: string[] = [];
  if (body) leadText(body as unknown as PageNode, lead);
  assertPageContent(document.querySelector("title")?.textContent ?? "", body ? lead.join("") : stripTags(html));
  assertPageContent(document.querySelector("h1")?.textContent ?? "", "");
  return document;
}

// A photo essay can embed megabytes of base64 in a few dozen attributes. parse5 builds those
// values a character at a time on the second parse. Drop just the bulky inline data before
// either Readability or the detail selectors run. Leave captions, lazy URLs and scripts alone.
const INLINE_IMAGE_LIMIT = 32 * 1024;
export function limitInlineImages(document: ReturnType<typeof parseHTML>["document"]): boolean {
  let remaining = 128 * 1024;
  let reduced = false;
  for (const image of document.querySelectorAll("img, source, image")) {
    for (const attr of [...image.attributes]) {
      if (!/^\s*data:image\//i.test(attr.value)) continue;
      if (attr.value.length > Math.min(remaining, INLINE_IMAGE_LIMIT)) {
        image.removeAttribute(attr.name);
        reduced = true;
      } else remaining -= attr.value.length;
    }
  }
  return reduced;
}

// RSS and Atom can supply complete articles directly, without the detail-page parser.
export function boundedImageHtml(html: string): string {
  if (html.length <= INLINE_IMAGE_LIMIT || !/data:image\//i.test(html)) return html;
  const { document } = parseHTML(html);
  return limitInlineImages(document) ? document.toString() : html;
}
