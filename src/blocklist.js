/**
 * Simple Site Blocker — blocklist parsing and rule construction.
 *
 * This module defines what a line in the blocklist means. It is imported by the service
 * worker (which turns entries into declarativeNetRequest rules), by the options page
 * (which validates the list and reports on it) and by the popup (which edits it), so
 * every surface interprets the list identically.
 *
 * Entry shapes — the presence of a path is the whole syntax:
 *
 *   example.com        domain entry: the domain, all of its subdomains, and every path
 *   example.com/a/b    path entry:   /a/b and everything under it, on that domain and
 *                                    its subdomains, leaving the rest of the site alone
 */

/**
 * Characters that declarativeNetRequest's `urlFilter` treats as syntax. There is no escape
 * form for them, so a path containing one is rejected rather than silently mismatched.
 */
const URL_FILTER_METACHARACTERS = Object.freeze(["*", "^", "|"]);

/**
 * Hostname validation is strict on purpose. `updateDynamicRules` rejects the whole batch if
 * any single rule is malformed, so one bad line would otherwise take down every rule in the
 * list. Anything questionable is refused here, where it can be reported against its line.
 */
const MAX_HOSTNAME_LENGTH = 253;
const MAX_LABEL_LENGTH = 63;

/** A host label. Underscores are not proper DNS, but such hosts exist and the browser opens them. */
const LABEL_PATTERN = /^[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?$/;

/**
 * The endings under which a country hands out addresses, such as `com.tr` and `co.uk`: a word
 * for a kind of owner that many countries use, and two letters for the country. The full list
 * of such endings has thousands of lines and changes all the time. What is missing here on
 * purpose are words that are also names of sites, such as `web.de`.
 */
const COUNTRY_ENDING_PATTERN = /^(?:ac|com?|edu|gen|go|gob|gouv|gov|mil|ne|net|or|org|sch)\.[a-z]{2}$/;

const IPV4_PATTERN = /^\d+\.\d+\.\d+\.\d+$/;

/** What `^` in a `urlFilter` matches, apart from the end of the URL. */
const SEPARATOR_PATTERN = /[^a-z0-9_.%-]/i;

/**
 * An escape for a character that a path can just as well have as it is: `%61` is an `a`.
 * Slashes, `%`, `?`, `#` and what `urlFilter` treats as syntax are not among them.
 */
const NEEDLESS_ESCAPE_PATTERN = /%(?:2[14678-9bcde]|3[0-9abd]|4[0-9a-f]|5[0-9af]|6[1-9a-f]|7[0-9ae])/gi;

/**
 * The browser's ceiling on dynamic rules that redirect, `MAX_NUMBER_OF_UNSAFE_DYNAMIC_RULES`.
 * The better known `MAX_NUMBER_OF_DYNAMIC_RULES` (30,000) counts only rules that block, allow
 * or upgrade. One rule too many and the browser refuses the whole batch.
 */
export const MAX_RULES = 5000;

/** Base used to canonicalize paths. Never requested; `.invalid` is reserved for this. */
const PATH_CANONICALIZATION_BASE = "http://simple-site-blocker.invalid";

/**
 * @typedef {object} Entry
 * @property {string}      domain Canonical, lowercase, punycode host without a leading `www.`.
 * @property {string|null} path   Normalized path beginning with `/`, or null for a domain entry.
 * @property {number}      line   1-based line number the entry came from.
 * @property {string}      key    Stable identity, `domain` or `domain + path`.
 */

/**
 * @typedef {object} Warning
 * @property {number} line     1-based line number.
 * @property {'error'|'notice'} severity `error` means the line was ignored.
 * @property {string} code     Machine-readable reason, e.g. `invalid-host`.
 * @property {string} text     Explanation for the person.
 */

/**
 * @typedef {object} RemovedLine
 * @property {string}      line  As it was written.
 * @property {number}      at    Its place, counted from 0.
 * @property {string|null} above The line above it, or null for the first one.
 */

/**
 * Parse blocklist text into entries plus everything worth telling the user about.
 *
 * Parsing never throws and never stops early: one bad line cannot take the rest of the
 * list down with it. Entries past `MAX_RULES` are reported and left out, so every surface
 * counts only what is really enforced.
 *
 * @param   {string} text Raw blocklist text, one entry per line.
 * @returns {{entries: Entry[], warnings: Warning[]}}
 */
export function parseBlocklist(text) {
  /** @type {Entry[]} */
  const entries = [];
  /** @type {Warning[]} */
  const warnings = [];
  const firstSeenAt = new Map();

  String(text ?? "")
    .split(/\r?\n/)
    .forEach((rawLine, index) => {
      const line = index + 1;
      const source = rawLine.trim();
      if (source === "" || source.startsWith("#")) return;

      const parsed = parseLine(source, line);
      warnings.push(...parsed.warnings);
      if (!parsed.entry) return;

      const duplicateOf = firstSeenAt.get(parsed.entry.key);
      if (duplicateOf !== undefined) {
        warnings.push(
          notice(line, "duplicate", `Already on line ${duplicateOf}. This line is ignored.`)
        );
        return;
      }

      firstSeenAt.set(parsed.entry.key, line);
      entries.push(parsed.entry);
    });

  const excess = entries.splice(MAX_RULES);
  if (excess.length > 0) {
    warnings.push(
      error(excess[0].line, "rule-limit", `The browser allows ${MAX_RULES} rules. Nothing from this line on is blocked.`)
    );
  }

  warnings.push(...findRedundantEntries(entries));
  warnings.sort((a, b) => a.line - b.line);

  return { entries, warnings };
}

/**
 * Turn entries into declarativeNetRequest rules, one rule per entry.
 *
 * @param   {Entry[]} entries
 * @param   {number}  [startId] First rule id; ids are assigned consecutively from here.
 * @returns {object[]} Rules ready for `chrome.declarativeNetRequest.updateDynamicRules`.
 */
export function buildRules(entries, startId = 1) {
  return entries.map((entry, index) => ({
    id: startId + index,
    priority: 1,
    action: {
      type: "redirect",
      redirect: {
        extensionPath: blockedPagePath(entry)
      }
    },
    condition: buildCondition(entry)
  }));
}

/**
 * The browser remembers an icon by the address of its page, and gives it to every site that leads
 * there. So this must stay an address that never had an icon: should the page ever get one and
 * lose it again, the address has to change with it.
 *
 * @param   {Entry} entry
 * @returns {string} The Blocked page, told which entry sent the visitor there.
 */
export function blockedPagePath(entry) {
  return `/src/blocked.html?entry=${encodeURIComponent(entry.key)}`;
}

/**
 * @param   {Entry[]} entries
 * @returns {Map<string, Entry>} The entries by key, for `findCovering` and `findBlocking`.
 */
export function indexEntries(entries) {
  return new Map(entries.map((entry) => [entry.key, entry]));
}

/**
 * Find an entry that blocks everything `domain + path` stands for: the same place, a path
 * above it, or either of those on a domain above it.
 *
 * This mirrors what the browser does with the rules from `buildCondition`.
 *
 * @param   {Map<string, Entry>} index
 * @param   {string}      domain Canonical host.
 * @param   {string|null} path   Canonical path, or null for the whole domain.
 * @param   {Entry}       [self] An entry that does not count, when asking about itself.
 * @returns {Entry|null}
 */
export function findCovering(index, domain, path, self) {
  const prefixes = [""];
  for (let end = 1; path && end <= path.length; end += 1) {
    if (end === path.length || SEPARATOR_PATTERN.test(path[end])) prefixes.push(path.slice(0, end));
  }

  const labels = domain.split(".");
  for (let first = 0; first < labels.length; first += 1) {
    const parent = labels.slice(first).join(".");
    for (const prefix of prefixes) {
      const entry = index.get(parent + prefix);
      if (entry && entry !== self) return entry;
    }
  }

  return null;
}

/**
 * Find the entry that blocks the place of another one: that one itself, or a broader one when it is
 * no longer on the list. The Blocked page and the popup both ask here, so they name the same.
 *
 * @param   {Map<string, Entry>} index
 * @param   {Entry} entry
 * @returns {Entry|null}
 */
export function findStanding(index, entry) {
  return index.get(entry.key) ?? findCovering(index, entry.domain, entry.path);
}

/**
 * Find the entries that block only a part of a site: a path on it, on a domain above it or below it,
 * or a subdomain.
 *
 * @param   {Entry[]} entries
 * @param   {string}  domain Canonical host.
 * @returns {Entry[]}
 */
export function findParts(entries, domain) {
  const isWithin = (inner, outer) => inner === outer || inner.endsWith(`.${outer}`);
  return entries.filter(
    (entry) =>
      entry.key !== domain && (isWithin(entry.domain, domain) || (entry.path && isWithin(domain, entry.domain)))
  );
}

/**
 * Find the entry that blocks an address, or null when none does.
 *
 * @param   {Map<string, Entry>} index
 * @param   {string|undefined}   url
 * @returns {Entry|null}
 */
export function findBlocking(index, url) {
  const domain = hostnameFromUrl(url);
  return domain ? findCovering(index, domain, simplifyPath(new URL(url).pathname)) : null;
}

/**
 * Reduce a host to the canonical form used throughout the extension: lowercase, punycode,
 * no port, no credentials, no trailing dot, no leading `www.`.
 *
 * Dropping `www.` is deliberate. Someone pasting `www.example.com` from the address bar
 * means the site, not that one subdomain, and the rule covers subdomains either way. It stays
 * where only the ending of a country would be left: `www.com.tr` is not every site in `com.tr`,
 * and `www.gov.uk` is a site of its own.
 *
 * @param   {string} value
 * @returns {string|null} The canonical host, or null if it is not a usable hostname.
 */
export function normalizeHostname(value) {
  const candidate = String(value ?? "")
    .trim()
    .split(/[/\\?#]/)[0]
    .replace(/\.$/, "");

  if (candidate === "") return null;

  let hostname;
  try {
    // The URL parser lowercases the host and converts internationalized names to
    // punycode, which is the form the browser actually puts on the wire.
    ({ hostname } = new URL(`http://${candidate}`));
  } catch {
    return null;
  }

  if (!isValidHostname(hostname)) return null;

  // The URL parser reads `3.14` as the address 3.0.0.14, which nobody means.
  if (IPV4_PATTERN.test(hostname) && hostname !== candidate) return null;

  if (hostname.startsWith("www.")) {
    const withoutWww = hostname.slice(4);
    // Re-validating guards against turning the real domain `www.com` into the bare TLD.
    if (isValidHostname(withoutWww) && !COUNTRY_ENDING_PATTERN.test(withoutWww)) return withoutWww;
  }

  return hostname;
}

/**
 * The canonical domain for a browser tab, or null if the tab is not a blockable page
 * (`brave://`, `chrome-extension://`, the new tab page, a tab with no URL yet).
 *
 * @param   {string|undefined} url
 * @returns {string|null}
 */
export function hostnameFromUrl(url) {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return normalizeHostname(parsed.hostname);
  } catch {
    return null;
  }
}

/**
 * Append an entry, leaving the rest of the text — comments, order, spacing — intact.
 *
 * @param   {string} text
 * @param   {string} value A domain or `domain/path` line.
 * @returns {string}
 */
export function addEntry(text, value) {
  const body = String(text ?? "");
  const separator = body.length > 0 && !body.endsWith("\n") ? "\n" : "";
  return `${body}${separator}${value}\n`;
}

/**
 * Remove every line that resolves to `key`, leaving comments, blank lines and unrelated
 * entries untouched. Lines are matched on their parsed identity, not their text, so
 * `https://www.Example.com/` is removed by the key `example.com`.
 *
 * A domain entry's key is the bare domain, so removing `example.com` never touches the
 * path entries listed under it.
 *
 * @param   {string} text
 * @param   {string} key
 * @returns {{text: string, removed: RemovedLine[]}} The rest, and what `restoreEntry` needs.
 */
export function removeEntry(text, key) {
  const lines = String(text ?? "").split(/\r?\n/);
  const kept = [];
  /** @type {RemovedLine[]} */
  const removed = [];

  lines.forEach((line, at) => {
    const source = line.trim();
    const { entry } = source === "" || source.startsWith("#") ? { entry: null } : parseLine(source, 0);

    if (entry?.key === key) removed.push({ line, at, above: lines[at - 1] ?? null });
    else kept.push(line);
  });

  return { text: kept.join("\n"), removed };
}

/**
 * Put lines back that `removeEntry` took away, as they were written: with the comment behind the
 * address, and in their old place. When the list has changed since, that is below the line they
 * stood under, or at the end if that one is gone.
 *
 * @param   {string} text
 * @param   {RemovedLine[]} removed
 * @returns {string}
 */
export function restoreEntry(text, removed) {
  return removed.reduce((list, { line, at, above }) => {
    const lines = list.split(/\r?\n/);
    const places = above === null ? [0] : lines.flatMap((each, index) => (each === above ? [index + 1] : []));
    if (places.length === 0) return addEntry(list, line);

    // The same line, an empty one above all, can be there more than once.
    const place = places.reduce((best, each) => (Math.abs(each - at) < Math.abs(best - at) ? each : best));
    lines.splice(place, 0, line);
    return lines.join("\n");
  }, String(text ?? ""));
}

/**
 * Render an entry the way it would be written in the blocklist.
 *
 * @param   {Entry} entry
 * @returns {string}
 */
export function formatEntry(entry) {
  return entry.path ? `${entry.domain}${entry.path}` : entry.domain;
}

/**
 * How many rules there are and whether they count, as the options page and the popup say it.
 *
 * @param   {number}  count
 * @param   {boolean} enabled
 * @returns {string}
 */
export function describeRules(count, enabled) {
  if (count === 0) return "No rules yet";
  return `${count} ${count === 1 ? "rule" : "rules"} ${enabled ? "active" : "paused"}`;
}

/* -------------------------------------------------------------------------- */
/* Internals                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * @param   {string} source Trimmed, non-comment line.
 * @param   {number} line
 * @returns {{entry: Entry|null, warnings: Warning[]}}
 */
function parseLine(source, line) {
  /** @type {Warning[]} */
  const warnings = [];
  const refuse = (code, text) => ({
    entry: null,
    warnings: [...warnings, error(line, code, `${text} This line is ignored.`)]
  });

  // A comment may follow the address. An address never has a space before its `#`.
  const address = source.replace(/\s+#.*$/, "");

  // A line that would be a rule but never block what its writer meant is refused, with what to
  // write instead. What follows a `?` or a `#` does not matter for that, as it is ignored anyway.
  const written = address.split(/[?#]/)[0];

  const plain = written.replace(/^\*:\/\//, "").replace(/^(https?:\/\/)?\*\./i, "$1").replace(/\/\*+$/, "");
  const meant = plain === written ? null : parseLine(plain, line).entry;
  if (meant) return refuse("wildcard", `There are no wildcards. Write ${formatEntry(meant)}, which covers all of it.`);

  const hasSpace = /\s/.test(written);
  if (hasSpace || /[,;]$/.test(written)) {
    const [first] = written.split(/[\s,;]/);
    if (parseLine(first, line).entry === null) return refuse("invalid-host", `"${address}" is not a site address.`);
    if (!hasSpace) return refuse("separator", `Write the address without the ${written.at(-1)} at its end.`);
    return refuse(
      "space",
      `There is a space in "${address}". Write one address on a line, # before a comment, and %20 for a space in a path.`
    );
  }

  // Drop a scheme, so a line pasted from the address bar works as-is.
  const withoutScheme = address.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "");

  // Everything from the first `/`, `?` or `#` is the path side; the rest is the host side.
  // Browsers read a backslash as a slash.
  const boundary = withoutScheme.search(/[/\\?#]/);
  const hasPathSide = boundary !== -1;
  let hostPart = hasPathSide ? withoutScheme.slice(0, boundary) : withoutScheme;
  let pathPart = hasPathSide ? withoutScheme.slice(boundary) : "";

  // Credentials and a port can only appear on the host side.
  const credentialsEnd = hostPart.lastIndexOf("@");
  if (credentialsEnd !== -1 && withoutScheme === address) {
    return refuse("email", `"${address}" is an e-mail address, not a site address.`);
  }
  if (credentialsEnd !== -1) hostPart = hostPart.slice(credentialsEnd + 1);
  const withoutPort = hostPart.replace(/:\d+$/, "");
  const hasPort = withoutPort !== hostPart;
  hostPart = withoutPort;

  const domain = normalizeHostname(hostPart);
  if (domain === null) return refuse("invalid-host", `"${address}" is not a site address.`);

  if (credentialsEnd !== -1) {
    warnings.push(
      notice(line, "credentials-dropped", "What stands before the @ is ignored. Only the address after it counts.")
    );
  }
  if (hasPort) {
    warnings.push(notice(line, "port-dropped", "The port is ignored. This line counts on every port."));
  }

  if (domain.includes("xn--") && !/xn--/i.test(hostPart)) {
    warnings.push(
      notice(line, "punycode", `Browsers write this address as ${domain}, and so does the Blocked page.`)
    );
  }

  // A query string or fragment does not identify a different page for our purposes.
  const queryStart = pathPart.search(/[?#]/);
  if (queryStart !== -1) pathPart = pathPart.slice(0, queryStart);

  // Checked as typed, before canonicalization. Some browsers percent-encode these on the
  // way to the wire and some leave them alone, so a rule built from one could silently
  // never fire. Refusing the line says so out loud instead.
  const unsupported = URL_FILTER_METACHARACTERS.filter((character) => pathPart.includes(character));
  if (unsupported.length > 0) {
    return refuse("unsupported-path-character", `A path cannot contain ${unsupported.join(" ")}.`);
  }

  const canonical = pathPart === "" ? "" : canonicalizePath(pathPart);
  if (canonical === null) return refuse("invalid-path", `The path in "${address}" cannot be read.`);

  // The trailing `^` in the generated pattern already covers a trailing slash, so normalize
  // that away.
  const path = simplifyPath(canonical).replace(/\/+$/, "");

  const entry = makeEntry(domain, path === "" ? null : path, line);

  if (queryStart !== -1) {
    warnings.push(
      notice(line, "query-dropped", `What follows the ? or # is ignored, so all of ${formatEntry(entry)} is blocked.`)
    );
  } else if (hasPathSide && !entry.path) {
    warnings.push(notice(line, "no-path", `There is no path, so all of ${domain} is blocked.`));
  }

  return { entry, warnings };
}

/**
 * Reduce a path to the exact form the browser puts on the wire, so the generated pattern
 * and the real request agree.
 *
 * The URL parser is used rather than `encodeURI` because it is idempotent: it percent-
 * encodes what needs encoding and leaves existing escapes alone, so `/a b` and `/a%20b`
 * both land on `/a%20b` instead of the second becoming `/a%2520b`.
 *
 * The base is put in front rather than passed as the second argument: a path that begins
 * with two slashes would otherwise be read as a host of its own.
 *
 * @param   {string} path A path beginning with `/`.
 * @returns {string|null}
 */
function canonicalizePath(path) {
  try {
    return new URL(PATH_CANONICALIZATION_BASE + path).pathname;
  } catch {
    return null;
  }
}

/**
 * Bring the ways to write one path together: without needless escapes, which the URL parser
 * leaves alone, and in lowercase, because matching is case-insensitive.
 *
 * @param   {string} path As the URL parser gives it.
 * @returns {string}
 */
function simplifyPath(path) {
  return path.replace(NEEDLESS_ESCAPE_PATTERN, decodeURIComponent).toLowerCase();
}

/**
 * @param   {string} hostname Already lowercased and punycoded by the URL parser.
 * @returns {boolean}
 */
function isValidHostname(hostname) {
  if (hostname.length === 0 || hostname.length > MAX_HOSTNAME_LENGTH) return false;

  const labels = hostname.split(".");
  // A single label such as `hello` is far more likely to be a typo than a real target.
  if (labels.length < 2) return false;

  return labels.every(
    (label) => label.length <= MAX_LABEL_LENGTH && LABEL_PATTERN.test(label)
  );
}

/**
 * Build the rule condition for an entry.
 *
 * Domain entries use `requestDomains`, which matches a domain and all of its subdomains by
 * definition — no pattern syntax to get wrong, and it can never match `notexample.com`.
 *
 * Path entries cannot be expressed that way, so they use a `urlFilter` pattern:
 *
 *   ||example.com/a/b^
 *   ^^                    anchors at a domain boundary, so subdomains are included
 *     ^^^^^^^^^^^^^^^     matched literally
 *                    ^    separator: any character that is not a letter, digit, `_`, `-`,
 *                         `.` or `%` — and it also matches the end of the URL
 *
 * That final `^` is what produces "this path and everything under it" exactly:
 * `/a/b`, `/a/b/`, `/a/b/c` and `/a/b?x=1` all match, while `/a/bc` does not.
 *
 * `isUrlFilterCaseSensitive` is set explicitly rather than left to the default, which has
 * differed between Chromium versions.
 *
 * @param   {Entry} entry
 * @returns {object}
 */
function buildCondition(entry) {
  if (entry.path) {
    return {
      urlFilter: `||${entry.domain}${entry.path}^`,
      isUrlFilterCaseSensitive: false,
      resourceTypes: ["main_frame"]
    };
  }

  return {
    requestDomains: [entry.domain],
    resourceTypes: ["main_frame"]
  };
}

/**
 * Point out entries that add nothing because a broader entry already covers them.
 * The rules are still created — this is information, not an error.
 *
 * @param   {Entry[]} entries
 * @returns {Warning[]}
 */
function findRedundantEntries(entries) {
  /** @type {Warning[]} */
  const warnings = [];
  const index = indexEntries(entries);

  for (const entry of entries) {
    const broader = findCovering(index, entry.domain, entry.path, entry);
    if (broader) {
      warnings.push(
        notice(entry.line, "redundant", `Line ${broader.line} already blocks this, with everything on ${formatEntry(broader)}.`)
      );
    }
  }

  return warnings;
}

/**
 * @param   {string}      domain
 * @param   {string|null} path
 * @param   {number}      line
 * @returns {Entry}
 */
function makeEntry(domain, path, line) {
  return { domain, path, line, key: path ? `${domain}${path}` : domain };
}

/** @returns {Warning} */
function error(line, code, text) {
  return { line, severity: "error", code, text };
}

/** @returns {Warning} */
function notice(line, code, text) {
  return { line, severity: "notice", code, text };
}
