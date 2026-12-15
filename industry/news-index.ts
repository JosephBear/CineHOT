/** This address opens an intermediary. Its HTML is not the publisher's story. */
export function isNewsIndexLink(value: string): boolean {
  let url: URL;
  try { url = new URL(value); } catch { return false; }
  return url.origin === "https://news.google.com" && !url.username && !url.password
    && /^\/(?:rss\/)?articles\/[A-Za-z0-9_-]+\/?$/.test(url.pathname);
}
