import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const template = (name: string) => readFileSync(new URL("../deploy/" + name, import.meta.url), "utf8");

test("public proxy templates keep private pages, navigation data and login off the public origin", () => {
  for (const filename of ["campus/nginx.conf.example", "oracle/nginx.conf.example", "vps/Caddyfile.example"]) {
    const text = template(filename);
    const pattern = filename.includes("Caddy")
      ? /@private path_regexp private \(\?i\)(\S+)\s+respond @private 404/.exec(text)
      : /location ~\* (\S+) \{ return 404; \}/.exec(text);
    assert.ok(pattern, filename);
    // The templates use the same anchored subset of PCRE and RE2.
    const blocked = new RegExp(pattern[1]!, "i");
    for (const path of ["/admin", "/admin.data", "/AdMin/review.data", "/preview/guide", "/api/admin/me", "/api/auth/login", "//admin/education"]) {
      assert.match(path, blocked, filename);
    }
    for (const path of ["/", "/all", "/topics/film-education", "/education.data", "/api/site/education", "/api/health"]) {
      assert.doesNotMatch(path, blocked, filename);
    }
  }
});

test("campus template verifies upstream TLS and does not forward credentials or override private cache policy", () => {
  const text = template("campus/nginx.conf.example");
  assert.match(text, /proxy_ssl_verify on;/);
  assert.match(text, /proxy_ssl_server_name on;/);
  assert.match(text, /proxy_ssl_trusted_certificate \/etc\/ssl\/certs\/ca-certificates\.crt;/);
  for (const header of ["Cookie", "Authorization", "X-CSRF-Token"]) assert.ok(text.includes(`proxy_set_header ${header} "";`));
  assert.match(text, /proxy_hide_header Set-Cookie;/);
  assert.doesNotMatch(text, /^\s*proxy_ignore_headers/m);
  assert.match(text, /proxy_cache_use_stale off;/);
});
