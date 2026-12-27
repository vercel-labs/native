// The cookie rules on their own: URL matching, the Set-Cookie grammar, the Domain/Path/Secure/
// SameSite/prefix rules, and the Public Suffix List check that keeps a server off a suffix it
// doesn't own. The rules are pure, so this runs without a compiler or a host.
//   npm test

import {
  MAX_COOKIE_BYTES,
  MAX_TOTAL,
  cookieAllowedFor,
  defaultPath,
  domainMatches,
  isPublicSuffix,
  oldestCookie,
  parseCookieDate,
  parseCookieUrl,
  parseSetCookie,
} from "../runtime/cookie-rules.ts";
import { PSL_COUNTS } from "../runtime/psl-data.ts";
import { cookieUrlFromUrl, mayStoreCookie, originOfUrl } from "../runtime/cookie-rules.ts";

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}

const URL_ = parseCookieUrl("https://api.example.com:8443/a/b?q=1")!;
check("a URL splits into host, path, site and scheme", URL_.host === "api.example.com" && URL_.path === "/a/b"
  && URL_.site === "https://api.example.com" && URL_.secure, JSON.stringify(URL_));
check("a trailing dot on the host is dropped", parseCookieUrl("http://Example.COM./x")?.host === "example.com");
check("a ws URL is a cookie URL", parseCookieUrl("wss://example.com/socket") !== null);
check("a file URL is not", parseCookieUrl("file:///x") === null);

// --- The Public Suffix List.
check("the list has rules", PSL_COUNTS[0] > 8000 && PSL_COUNTS[1] > 100, JSON.stringify(PSL_COUNTS));
check("a top-level label is a public suffix", isPublicSuffix("com") && isPublicSuffix("uk"));
check("a two-label rule is a public suffix", isPublicSuffix("co.uk"));
check("a registrable domain under it is not", !isPublicSuffix("example.co.uk"));
check("a private suffix is a public suffix", isPublicSuffix("github.io"));
check("a registrable domain under a private suffix is not", !isPublicSuffix("user.github.io"));
check("a multi-label private suffix is one", isPublicSuffix("s3.amazonaws.com"));
check("a wildcard rule makes one label under it a suffix", isPublicSuffix("foo.ck") && !isPublicSuffix("bar.foo.ck"));
check("an exception rule is not a suffix", !isPublicSuffix("www.ck"));
check("a reversed name can't fake a rule", !isPublicSuffix("com.example"));

// --- Domain matching.
check("a host matches itself", domainMatches("a.example.com", "a.example.com"));
check("a host matches its parent", domainMatches("a.example.com", "example.com"));
check("a suffix that isn't a label boundary doesn't match", !domainMatches("notexample.com", "example.com"));
check("an IP doesn't match a suffix of itself", !domainMatches("127.0.0.1", "0.0.1"));

// --- Paths.
check("the default path is the request's directory", defaultPath("/a/b/c") === "/a/b" && defaultPath("/x") === "/" && defaultPath("/") === "/");
check("a cookie path matches itself and below it", cookieAllowedFor(
  { name: "a", value: "1", domain: "e.com", hostOnly: true, path: "/deep", secure: false, httpOnly: false, sameSite: "lax", expires: 0, created: 0 },
  parseCookieUrl("http://e.com/deep/x")!, false, "GET", false, 1));
check("a cookie path doesn't match a sibling whose name shares its prefix", !cookieAllowedFor(
  { name: "a", value: "1", domain: "e.com", hostOnly: true, path: "/deep", secure: false, httpOnly: false, sameSite: "lax", expires: 0, created: 0 },
  parseCookieUrl("http://e.com/deeper")!, false, "GET", false, 1));

// --- The Set-Cookie grammar and the security rules.
const NOW = Date.UTC(2026, 0, 1);
const set = (url: string, header: string) => parseSetCookie(parseCookieUrl(url)!, header, NOW);
check("a plain cookie takes the request host and directory",
  set("https://a.example.com/x/y", "n=v")?.domain === "a.example.com" && set("https://a.example.com/x/y", "n=v")?.path === "/x"
  && set("https://a.example.com/", "n=v")?.hostOnly === true);
check("Domain a server doesn't own is refused",
  set("https://a.example.com/", "n=v; Domain=example.net") === null);
check("Domain on a public suffix the host doesn't own is refused",
  set("https://foo.co.uk/", "n=v; Domain=co.uk") === null);
check("Domain on a public suffix the host *is* is host-only",
  set("https://co.uk/", "n=v; Domain=co.uk")?.hostOnly === true);
check("a private suffix is refused the same way",
  set("https://user.github.io/", "n=v; Domain=github.io") === null);
check("a registrable Domain is accepted and not host-only",
  set("https://a.example.com/", "n=v; Domain=example.com")?.hostOnly === false);
check("an IP's suffix can't be named", set("http://127.0.0.1/", "n=v; Domain=0.0.1") === null);

check("Secure is refused over plain http", set("http://example.com/", "n=v; Secure") === null);
check("Secure is taken on localhost over http", set("http://localhost/", "n=v; Secure") !== null);
check("__Secure- needs Secure", set("https://example.com/", "__Secure-a=1") === null && set("https://example.com/", "__Secure-a=1; Secure") !== null);
check("__Host- needs Secure and no Domain", set("https://example.com/", "__Host-a=1; Secure; Path=/") !== null
  && set("https://example.com/", "__Host-a=1; Path=/; Secure; Domain=example.com") === null);
check("__Host- needs Path=/", set("https://example.com/", "__Host-a=1; Secure; Path=/x") === null);
check("SameSite=None needs Secure", set("http://example.com/", "n=v; SameSite=None") === null
  && set("https://example.com/", "n=v; SameSite=None; Secure") !== null);
check("an empty name is refused", set("https://example.com/", "=v") === null);
check("a control character is refused", set("https://example.com/", "a=b\u0001") === null);
check("an over-long cookie is refused", set("https://example.com/", "a=" + "x".repeat(MAX_COOKIE_BYTES)) === null);

check("Max-Age wins over Expires", (() => {
  const cookie = set("https://example.com/", "n=v; Max-Age=60; Expires=Wed, 21 Oct 2015 07:28:00 GMT");
  return cookie !== null && cookie.expires === NOW + 60000;
})());
check("a past Max-Age is an expiry in the past", (() => {
  const cookie = set("https://example.com/", "n=v; Max-Age=0");
  return cookie !== null && cookie.expires === NOW;
})());
check("a deletion cookie expires at the epoch instead of becoming a session cookie", (() => {
  const cookie = set("https://example.com/", "n=v; Expires=Thu, 01 Jan 1970 00:00:00 GMT");
  return cookie !== null && cookie.expires !== 0 && cookie.expires <= NOW;
})());
check("an unparsable Expires is ignored, leaving a session cookie", (() => {
  const cookie = set("https://example.com/", "n=v; Expires=not a date");
  return cookie !== null && cookie.expires === 0;
})());
check("an RFC 1123 date parses", parseCookieDate("Wed, 21 Oct 2015 07:28:00 GMT") === Date.UTC(2015, 9, 21, 7, 28, 0));
check("a date without its weekday parses", parseCookieDate("21 Oct 2015 07:28:00 GMT") === Date.UTC(2015, 9, 21, 7, 28, 0));
check("SameSite defaults to lax and is read case-insensitively",
  set("https://example.com/", "n=v")?.sameSite === "lax"
  && set("https://example.com/", "n=v; SameSite=STRICT")?.sameSite === "strict");

// --- Sending.
const cookie = (path: string, sameSite: string, secure = false) => ({
  name: "n", value: "v", domain: "site.example", hostOnly: false, path: path,
  secure: secure, httpOnly: false, sameSite: sameSite, expires: 0, created: 1,
});
const at = parseCookieUrl("https://sub.site.example/x")!;
check("a first-party request sends every SameSite", ["strict", "lax", "none"].every((mode) => cookieAllowedFor(cookie("/", mode), at, false, "POST", false, 2)));
check("a cross-site hop holds back Strict, and Lax too: a script's request is no navigation",
  !cookieAllowedFor(cookie("/", "strict"), at, true, "GET", false, 2)
  && !cookieAllowedFor(cookie("/", "lax"), at, true, "GET", false, 2)
  && cookieAllowedFor(cookie("/", "none"), at, true, "GET", false, 2));
check("a cross-site top-level navigation sends Lax on a safe method",
  cookieAllowedFor(cookie("/", "lax"), at, true, "GET", true, 2)
  && cookieAllowedFor(cookie("/", "lax"), at, true, "HEAD", true, 2));
check("a cross-site top-level navigation holds Lax back on a POST",
  !cookieAllowedFor(cookie("/", "lax"), at, true, "POST", true, 2)
  && cookieAllowedFor(cookie("/", "none"), at, true, "POST", true, 2));
check("a Secure cookie isn't sent over http", !cookieAllowedFor(cookie("/", "lax", true), parseCookieUrl("http://site.example/")!, false, "GET", false, 2));
check("an expired cookie isn't sent", !cookieAllowedFor({ ...cookie("/", "lax"), expires: 10 }, at, false, "GET", false, 20));

// --- The parsed URL the client uses is the one the jar reads: IDNA, case, trailing dot, userinfo,
// backslashes, and ports all agree.
const idna = cookieUrlFromUrl(new URL("http://user:pw@BÜCHER.Example.:8080/a/b?q=1"));
check("a parsed URL gives the jar its punycoded host without a trailing dot", idna.host === "xn--bcher-kva.example", idna.host);
check("its path and site come from the same parse", idna.path === "/a/b" && idna.site === "http://xn--bcher-kva.example", JSON.stringify(idna));
check("its origin keeps the port, as the client connects", originOfUrl(new URL("http://user:pw@BÜCHER.Example.:8080/a")) === "http://xn--bcher-kva.example.:8080");
check("a default port is named in the origin", originOfUrl(new URL("https://example.com/")) === "https://example.com:443");
const backslash = cookieUrlFromUrl(new URL("http://victim.example\\@evil.example/x"));
check("a backslash is a path separator, as the client parses it", backslash.host === "victim.example" && backslash.path === "/@evil.example/x", JSON.stringify(backslash));
const upper = cookieUrlFromUrl(new URL("HTTP://EXAMPLE.COM.:8080/A"));
check("case is normalized the same way for both", upper.host === "example.com" && originOfUrl(new URL("HTTP://EXAMPLE.COM.:8080/A")) === "http://example.com.:8080");

// --- A plain connection can't replace, expire or shadow a Secure cookie.
const secureCookie = { ...cookie("/", "lax"), secure: true };
const plainAt = parseCookieUrl("http://site.example/")!;
const secureAt = parseCookieUrl("https://site.example/")!;
check("a Secure cookie survives a plain response that names it", !mayStoreCookie(secureCookie, [secureCookie], plainAt));
check("a Secure cookie is replaced over https", mayStoreCookie(secureCookie, [secureCookie], secureAt));
check("a plain response holds back a cookie with a longer path and the same name",
  !mayStoreCookie({ ...cookie("/deeper", "lax") }, [secureCookie], plainAt));
check("a plain response holds back a cookie for a wider domain and the same name",
  !mayStoreCookie({ ...cookie("/", "lax"), domain: "example" }, [secureCookie], plainAt));
check("a plain response stores a cookie with another name", mayStoreCookie({ ...cookie("/", "lax"), name: "other" }, [secureCookie], plainAt));
check("a plain response stores a cookie whose path does not overlap",
  mayStoreCookie({ ...cookie("/deep/ab", "lax") }, [{ ...cookie("/deep/a", "lax"), secure: true }], plainAt));
check("a non-secure cookie is replaced either way", mayStoreCookie(cookie("/", "lax"), [cookie("/", "lax")], plainAt));
check("a new cookie is stored beside the jar", mayStoreCookie(cookie("/", "lax"), [], plainAt));

// --- The jar's total bound: over MAX_TOTAL, the oldest cookies go, so a wildcard's many names
// can't grow the jar (and the work each request does scanning it) without bound.
const many = (count: number) => Array.from({ length: count }, (_, i) => ({ ...cookie("/", "lax"), name: "n" + i, created: i + 1 }));
let fullJar = many(MAX_TOTAL + 3);
while (fullJar.length > MAX_TOTAL) {
  const oldest = oldestCookie(fullJar);
  if (oldest === null) break;
  fullJar = fullJar.filter((held) => held !== oldest);
}
check("the oldest cookie is the one a full jar drops", oldestCookie(many(3))?.name === "n0");
check("an empty jar has nothing to drop", oldestCookie([]) === null);
check("an over-full jar keeps its newest MAX_TOTAL cookies",
  fullJar.length === MAX_TOTAL && fullJar[0].name === "n3" && fullJar[fullJar.length - 1].name === "n" + (MAX_TOTAL + 2));
check("the total bound is Chrome's 3300", MAX_TOTAL === 3300);

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
