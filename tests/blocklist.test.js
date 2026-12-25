/**
 * Tests for the blocklist parser and rule builder.
 *
 * `src/blocklist.js` holds the logic and touches no extension API, just strings and the
 * standard URL parser. What the browser makes of its rules is in `blocking.test.js`.
 *
 * Run with:  node --test tests/blocklist.test.js
 * No dependencies, no build step, no test framework to install.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  addEntry,
  buildRules,
  findBlocking,
  findParts,
  findStanding,
  formatEntry,
  hostnameFromUrl,
  indexEntries,
  MAX_RULES,
  normalizeHostname,
  parseBlocklist,
  removeEntry,
  restoreEntry
} from "../src/blocklist.js";

/**
 * @param   {string} text
 * @returns {import("../src/blocklist.js").Entry[]}
 */
const entriesOf = (text) => parseBlocklist(text).entries;

/**
 * @param   {string} text
 * @returns {string[]} Warning codes, in line order.
 */
const codesOf = (text) => parseBlocklist(text).warnings.map((warning) => warning.code);

describe("domain entries", () => {
  it("reads a bare domain as a whole-site entry", () => {
    assert.deepEqual(entriesOf("instagram.com").map(formatEntry), ["instagram.com"]);
    assert.equal(entriesOf("instagram.com")[0].path, null);
  });

  it("accepts a line pasted straight from the address bar", () => {
    const variants = [
      "https://instagram.com",
      "http://www.instagram.com",
      "www.instagram.com",
      "INSTAGRAM.com",
      "instagram.com.",
      "instagram.com:443"
    ];

    for (const variant of variants) {
      assert.deepEqual(entriesOf(variant).map(formatEntry), ["instagram.com"], variant);
    }
  });

  it("strips credentials from the host side only", () => {
    assert.deepEqual(entriesOf("https://user:pass@example.com/a").map(formatEntry), [
      "example.com/a"
    ]);
  });

  it("keeps www.com intact rather than reducing it to a bare TLD", () => {
    assert.deepEqual(entriesOf("www.com").map(formatEntry), ["www.com"]);
  });

  it("keeps www. where only the ending of a country would be left", () => {
    for (const host of ["www.com.tr", "www.co.uk", "www.org.au", "www.gov.uk", "www.gob.mx", "www.ac.jp"]) {
      assert.equal(normalizeHostname(host), host);
      assert.equal(hostnameFromUrl(`https://${host}/x`), host);
    }
    assert.equal(findBlocking(indexEntries(entriesOf("www.com.tr")), "https://shop.com.tr/"), null);
    // These are sites, and those below them are.
    for (const [host, site] of [
      ["www.web.de", "web.de"],
      ["www.bbc.uk", "bbc.uk"],
      ["www.co.com", "co.com"],
      ["www.example.com.tr", "example.com.tr"],
      ["www.example.co.uk", "example.co.uk"]
    ]) {
      assert.equal(normalizeHostname(host), site);
    }
  });

  it("converts internationalized domains to the punycode the browser requests", () => {
    assert.equal(normalizeHostname("çiçeksepeti.com"), "xn--ieksepeti-p3ab.com");
    assert.equal(normalizeHostname("münchen.de"), "xn--mnchen-3ya.de");

    // The worked example in docs/ARCHITECTURE.md: case, `www.`, trailing dot and punycode
    // are all handled in one pass.
    assert.equal(normalizeHostname("WWW.Çiçek.com."), "xn--iek-1lab.com");
  });

  it("says so when an address is written differently by the browser", () => {
    assert.deepEqual(codesOf("çiçek.com"), ["punycode"]);
    assert.deepEqual(codesOf("xn--iek-1lab.com"), []);
  });

  it("accepts underscores, which browsers open", () => {
    assert.equal(normalizeHostname("my_site.example.com"), "my_site.example.com");
  });

  it("does not turn a number into an IPv4 address", () => {
    assert.deepEqual(codesOf("3.14"), ["invalid-host"]);
  });

  it("accepts hyphenated labels and IPv4 hosts", () => {
    assert.equal(normalizeHostname("news-site.example.com"), "news-site.example.com");
    assert.equal(normalizeHostname("192.168.1.10"), "192.168.1.10");
  });

  it("rejects hosts that would make the browser refuse the whole rule batch", () => {
    for (const host of ["...", "..", "-bad.com", "bad-.com", "a..b.com", "[::1]", "com"]) {
      assert.equal(normalizeHostname(host), null, host);
    }
  });
});

describe("path entries", () => {
  it("keeps the path when one is given", () => {
    const [entry] = entriesOf("reddit.com/r/all");
    assert.equal(entry.domain, "reddit.com");
    assert.equal(entry.path, "/r/all");
  });

  it("normalizes trailing slashes, query strings and case", () => {
    for (const line of [
      "reddit.com/r/all/",
      "reddit.com/r/all?sort=new",
      "https://www.reddit.com/r/ALL/#top"
    ]) {
      assert.deepEqual(entriesOf(line).map(formatEntry), ["reddit.com/r/all"], line);
    }
  });

  it("degrades to a whole-domain entry when the path is empty", () => {
    const [entry] = entriesOf("reddit.com/");
    assert.equal(entry.path, null);
    assert.ok(codesOf("reddit.com/").includes("no-path"));
  });

  it("percent-encodes a path so it matches the canonical request URL", () => {
    const [entry] = entriesOf("example.com/ç");
    assert.equal(entry.path, "/%c3%a7");
  });

  it("does not read a path with two slashes as another host", () => {
    assert.deepEqual(entriesOf("example.com//a/b").map(formatEntry), ["example.com//a/b"]);
  });

  it("reads a backslash as the browser does, as a slash", () => {
    assert.deepEqual(entriesOf("example.com\\a").map(formatEntry), ["example.com/a"]);
  });

  it("reads an escape that is not needed as the character it stands for", () => {
    assert.deepEqual(entriesOf("example.com/%61%2D%7e%40").map(formatEntry), ["example.com/a-~@"]);
    // These mean something else than the character, or cannot be in a rule.
    for (const kept of ["/a%2fb", "/a%3fb", "/a%23b", "/%2561", "/a%2ab"]) {
      assert.deepEqual(entriesOf(`example.com${kept}`).map(formatEntry), [`example.com${kept}`]);
    }
  });

  it("leaves an already-encoded path alone", () => {
    const [entry] = entriesOf("example.com/a%20b");
    assert.equal(entry.path, "/a%20b");
  });
});

describe("parts that are left out", () => {
  it("says that a port and what stands before an @ do not count", () => {
    for (const [line, codes] of [
      ["example.com:8080", ["port-dropped"]],
      ["https://example.com:443/", ["port-dropped", "no-path"]],
      ["https://someone@example.com", ["credentials-dropped"]],
      ["ftp://user:pass@example.com:21/a", ["credentials-dropped", "port-dropped"]],
      ["example.com/@name:1", []],
      ["https://user@nonsense:80", ["invalid-host"]]
    ]) {
      assert.deepEqual(codesOf(line), codes, line);
    }
  });

  it("names what is blocked when the end of an address is left out", () => {
    for (const [line, blocked] of [
      ["https://www.youtube.com/watch?v=abc", "youtube.com/watch"],
      ["example.com/?id=5", "example.com"],
      ["example.com?id=5", "example.com"],
      ["example.com/#/a b", "example.com"]
    ]) {
      const { entries, warnings } = parseBlocklist(line);
      assert.deepEqual(entries.map(formatEntry), [blocked], line);
      assert.deepEqual(warnings.map(({ text }) => text), [`What follows the ? or # is ignored, so all of ${blocked} is blocked.`]);
    }
  });
});

describe("rejected lines", () => {
  it("rejects things that are not site addresses", () => {
    for (const line of ["hello world", "hello", "hello,", "...", "http://", "- example.com", "*.com"]) {
      assert.deepEqual(entriesOf(line), [], line);
      assert.deepEqual(codesOf(line), ["invalid-host"], line);
    }
  });

  // Each of them would be a rule that counts and never blocks what its writer meant.
  it("refuses what is written behind an address without a #", () => {
    for (const [line, code] of [
      ["reddit.com/r/all - why", "space"],
      ["reddit.com/r/all // why", "space"],
      ["reddit.com/r/all why # because", "space"],
      ["reddit.com/r/all\twhy", "space"],
      ["reddit.com/ why", "space"],
      ["reddit.com // why", "space"],
      ["reddit.com:8080 /r/all", "space"],
      ["reddit.com/r/all, x.com", "space"],
      ["reddit.com x.com", "space"],
      ["reddit.com/r/all,", "separator"],
      ["reddit.com;", "separator"]
    ]) {
      assert.deepEqual(entriesOf(line), [], line);
      assert.deepEqual(codesOf(line), [code], line);
    }
    // A space that belongs to a path comes from the address bar like this.
    assert.deepEqual(entriesOf("https://example.com/New%20York").map(formatEntry), ["example.com/new%20york"]);
    assert.deepEqual(codesOf("https://example.com/New%20York"), []);
  });

  it("refuses an e-mail address rather than blocking its site", () => {
    for (const line of ["someone@example.com", "mailto:someone@example.com"]) {
      assert.deepEqual(entriesOf(line), [], line);
      assert.deepEqual(codesOf(line), ["email"], line);
    }
    assert.deepEqual(entriesOf("example.com/@someone").map(formatEntry), ["example.com/@someone"]);
  });

  it("says what to write instead of a wildcard", () => {
    for (const [line, instead] of [
      ["*.example.com", "example.com"],
      ["*://*.example.com/*", "example.com"],
      ["https://*.example.com/a/*", "example.com/a"],
      ["example.com/*", "example.com"]
    ]) {
      const { entries, warnings } = parseBlocklist(line);
      assert.deepEqual(entries, [], line);
      assert.deepEqual(warnings.map(({ severity, text }) => [severity, text]), [
        ["error", `There are no wildcards. Write ${instead}, which covers all of it. This line is ignored.`]
      ]);
    }
  });

  it("rejects urlFilter metacharacters in a path", () => {
    for (const line of ["reddit.com/r/al*", "reddit.com/a^b", "reddit.com/a|b"]) {
      assert.deepEqual(entriesOf(line), [], line);
      assert.deepEqual(codesOf(line), ["unsupported-path-character"], line);
    }
  });

  it("lets the rest of the list survive a bad line", () => {
    const entries = entriesOf("instagram.com\nhello world\nx.com");
    assert.deepEqual(entries.map(formatEntry), ["instagram.com", "x.com"]);
  });

  it("reports the line number of the offending line", () => {
    const { warnings } = parseBlocklist("instagram.com\n\n# comment\nhello world");
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0].line, 4);
    assert.equal(warnings[0].severity, "error");
  });
});

describe("comments, blanks and duplicates", () => {
  it("ignores comments and blank lines", () => {
    const text = "# social\ninstagram.com\n\n   \nx.com\n";
    assert.deepEqual(entriesOf(text).map(formatEntry), ["instagram.com", "x.com"]);
    assert.deepEqual(codesOf(text), []);
  });

  it("ignores a comment behind an address", () => {
    const text = "instagram.com # a time sink\nreddit.com/r/all  # and this";
    assert.deepEqual(entriesOf(text).map(formatEntry), ["instagram.com", "reddit.com/r/all"]);
    assert.deepEqual(codesOf(text), []);
  });

  it("collapses duplicates that differ only in formatting", () => {
    const text = "instagram.com\nhttps://WWW.Instagram.com/";
    assert.deepEqual(entriesOf(text).map(formatEntry), ["instagram.com"]);
    assert.ok(codesOf(text).includes("duplicate"));
  });

  it("treats a domain entry and a path entry on it as different entries", () => {
    const entries = entriesOf("reddit.com/r/all\nreddit.com/r/pics");
    assert.equal(entries.length, 2);
  });
});

describe("redundancy notices", () => {
  it("flags a path entry already covered by a whole-domain entry", () => {
    const { warnings } = parseBlocklist("reddit.com\nreddit.com/r/all");
    const redundant = warnings.filter((warning) => warning.code === "redundant");

    assert.equal(redundant.length, 1);
    assert.equal(redundant[0].line, 2);
    assert.equal(redundant[0].text, "Line 1 already blocks this, with everything on reddit.com.");
  });

  it("flags a path entry already covered by a broader path entry", () => {
    const { warnings } = parseBlocklist("reddit.com/r\nreddit.com/r/all");
    assert.equal(warnings.filter((warning) => warning.code === "redundant").length, 1);
  });

  it("flags whatever a domain above it covers", () => {
    for (const line of ["m.example.com", "m.example.com/a", "a.b.example.com"]) {
      assert.deepEqual(codesOf(`example.com\n${line}`), ["redundant"], line);
    }
    assert.deepEqual(codesOf("old.reddit.com/r/all\nreddit.com/r"), ["redundant"]);
  });

  it("does not flag what only looks alike", () => {
    assert.deepEqual(codesOf("example.com\nnotexample.com"), []);
    assert.deepEqual(codesOf("m.example.com/a\nexample.com/a/b"), []);
  });

  it("does not mistake a sibling path for a parent", () => {
    const { warnings } = parseBlocklist("reddit.com/r\nreddit.com/rss");
    assert.deepEqual(warnings, []);
  });
});

describe("rule construction", () => {
  it("matches a domain and its subdomains without pattern syntax", () => {
    const [rule] = buildRules(entriesOf("instagram.com"));

    assert.deepEqual(rule.condition, {
      requestDomains: ["instagram.com"],
      resourceTypes: ["main_frame"]
    });
  });

  it("anchors a path rule at a domain boundary and ends it with a separator", () => {
    const [rule] = buildRules(entriesOf("reddit.com/r/all"));

    assert.equal(rule.condition.urlFilter, "||reddit.com/r/all^");
    assert.equal(rule.condition.isUrlFilterCaseSensitive, false);
    assert.deepEqual(rule.condition.resourceTypes, ["main_frame"]);
  });

  it("only ever blocks top-level navigations", () => {
    const rules = buildRules(entriesOf("instagram.com\nreddit.com/r/all"));

    for (const rule of rules) {
      assert.deepEqual(rule.condition.resourceTypes, ["main_frame"]);
    }
  });

  it("redirects to the blocked page, naming the entry responsible", () => {
    const [rule] = buildRules(entriesOf("reddit.com/r/all"));

    assert.equal(rule.action.type, "redirect");
    assert.equal(
      rule.action.redirect.extensionPath,
      "/src/blocked.html?entry=reddit.com%2Fr%2Fall"
    );
  });

  it("assigns unique consecutive ids", () => {
    const rules = buildRules(entriesOf("a.com\nb.com\nc.com"));
    assert.deepEqual(rules.map((rule) => rule.id), [1, 2, 3]);
  });
});

describe("the browser's limit on rules", () => {
  const text = Array.from({ length: MAX_RULES + 2 }, (_, index) => `site${index}.com`).join("\n");

  it("leaves out what is past it, so that the rest still counts", () => {
    assert.equal(buildRules(entriesOf(text)).length, MAX_RULES);
  });

  it("names the first line that does not count", () => {
    const { warnings } = parseBlocklist(text);
    assert.deepEqual(warnings.map(({ code, line }) => [code, line]), [["rule-limit", MAX_RULES + 1]]);
  });
});

describe("finding the entry that blocks an address", () => {
  const index = indexEntries(entriesOf("instagram.com\nreddit.com/r/all\nexample.com/a%20b"));
  const blocking = (url) => findBlocking(index, url)?.key ?? null;

  it("covers a domain, its subdomains and every page", () => {
    for (const url of [
      "https://instagram.com/",
      "https://www.instagram.com/inbox",
      "http://m.instagram.com:8080/p/x?y=1"
    ]) {
      assert.equal(blocking(url), "instagram.com", url);
    }
  });

  it("covers a path and everything under it", () => {
    for (const end of ["", "/", "/top", "?sort=new", "#top", ":x"]) {
      assert.equal(blocking(`https://old.reddit.com/r/ALL${end}`), "reddit.com/r/all", end);
    }
    assert.equal(blocking("https://example.com/a b/c"), "example.com/a%20b");
    assert.equal(blocking("https://reddit.com/%72/%61ll"), "reddit.com/r/all");
  });

  it("leaves everything else alone", () => {
    for (const url of [
      "https://notinstagram.com/",
      "https://instagram.com.example.org/",
      "https://reddit.com/",
      "https://reddit.com/r/allnew",
      "https://reddit.com/r/programming?next=/r/all",
      "chrome-extension://abc/src/blocked.html?entry=instagram.com",
      undefined
    ]) {
      assert.equal(blocking(url), null, String(url));
    }
  });
});

describe("what else stands on the list about a place", () => {
  const entries = entriesOf("wide.com\nwide.com/a\nreddit.com/r/all\nold.reddit.com/r/pics\nm.example.com");

  it("names the entry itself, and a broader one when it is gone", () => {
    const [wide, narrow, path] = entries;
    assert.equal(findStanding(indexEntries(entries), narrow), narrow);
    assert.equal(findStanding(indexEntries([wide]), narrow), wide);
    assert.equal(findStanding(indexEntries([wide]), path), null);
  });

  it("finds the entries for a part of a site, above and below it", () => {
    const parts = (domain) => findParts(entries, domain).map(formatEntry);
    assert.deepEqual(parts("wide.com"), ["wide.com/a"]);
    assert.deepEqual(parts("reddit.com"), ["reddit.com/r/all", "old.reddit.com/r/pics"]);
    assert.deepEqual(parts("old.reddit.com"), ["reddit.com/r/all", "old.reddit.com/r/pics"]);
    assert.deepEqual(parts("new.reddit.com"), ["reddit.com/r/all"]);
    assert.deepEqual(parts("example.com"), ["m.example.com"]);
    assert.deepEqual(parts("m.example.com"), []);
    assert.deepEqual(parts("notreddit.com"), []);
  });
});

describe("editing helpers", () => {
  it("appends an entry without disturbing the existing text", () => {
    assert.equal(addEntry("# social\ninstagram.com", "x.com"), "# social\ninstagram.com\nx.com\n");
    assert.equal(addEntry("", "x.com"), "x.com\n");
    assert.equal(addEntry("a.com\n", "x.com"), "a.com\nx.com\n");
  });

  it("removes an entry by identity, not by literal text", () => {
    const text = "# keep me\nhttps://WWW.Instagram.com/\nx.com";
    assert.equal(removeEntry(text, "instagram.com").text, "# keep me\nx.com");
  });

  it("removing a domain leaves its path entries alone", () => {
    const text = "reddit.com\nreddit.com/r/all";
    assert.equal(removeEntry(text, "reddit.com").text, "reddit.com/r/all");
  });

  it("removes a single path entry", () => {
    const text = "reddit.com/r/all\nreddit.com/r/pics";
    assert.equal(removeEntry(text, "reddit.com/r/all").text, "reddit.com/r/pics");
  });

  it("puts an entry back as it was written and where it was", () => {
    for (const text of [
      "# social\na.com  # my reason\nb.com\n",
      "a.com # first\n\nb.com",
      "b.com\n\nhttps://www.A.com/ # last",
      "b.com\na.com # one\na.com # two\n\na.com # three\nc.com\n"
    ]) {
      const { text: without, removed } = removeEntry(text, "a.com");
      assert.deepEqual(entriesOf(without).filter(({ key }) => key === "a.com"), []);
      assert.equal(restoreEntry(without, removed), text);
    }
  });

  it("puts an entry back into a list that changed meanwhile", () => {
    const { removed } = removeEntry("# one\nx.com\n# two\na.com # why\nb.com\n", "a.com");
    assert.equal(
      restoreEntry("new.com\n# one\nx.com\n# two\nb.com\n", removed),
      "new.com\n# one\nx.com\n# two\na.com # why\nb.com\n"
    );
    // What stood above it is gone.
    assert.equal(restoreEntry("b.com", removed), "b.com\na.com # why\n");
  });
});

describe("tab URLs", () => {
  it("returns the canonical domain for ordinary pages", () => {
    assert.equal(hostnameFromUrl("https://www.instagram.com/inbox"), "instagram.com");
    assert.equal(hostnameFromUrl("http://m.example.com:8080/x?y=1"), "m.example.com");
  });

  it("returns null for anything that is not a web page", () => {
    for (const url of [
      "brave://settings",
      "chrome-extension://abc/page.html",
      "file:///C:/notes.txt",
      "about:blank",
      undefined,
      ""
    ]) {
      assert.equal(hostnameFromUrl(url), null, String(url));
    }
  });
});
