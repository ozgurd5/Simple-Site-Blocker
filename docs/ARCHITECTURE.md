# Simple Site Blocker — technical documentation

This document explains how Simple Site Blocker works, why it is built this way, and which of its
limits are deliberate. It is written for anyone modifying the extension.

**Contents**

1. [Design goals](#1-design-goals)
2. [How blocking works](#2-how-blocking-works)
3. [Rule construction](#3-rule-construction)
4. [The normalization pipeline](#4-the-normalization-pipeline)
5. [Permissions](#5-permissions)
6. [State and data flow](#6-state-and-data-flow)
7. [Module reference](#7-module-reference)
8. [Failure modes](#8-failure-modes)
9. [Non-goals](#9-non-goals)
10. [Testing](#10-testing)
11. [Extending the extension](#11-extending-the-extension)

---

## 1. Design goals

In priority order. Later goals give way to earlier ones.

1. **Blocking must not depend on the extension being awake.** A Manifest V3 service worker is
   terminated after a short idle period. Anything that has to run per-navigation to enforce a
   block is a design that fails intermittently. The one exception is what the browser's own
   rules cannot see; see [The second line](#the-second-line).
2. **One source of truth.** The list is the raw text the user typed. Everything else — the
   entries, the rules, the counts — is derived from it on demand and never stored.
3. **A wrong line must not break the right ones.** Parsing never throws and never stops early.
4. **No silent behavior.** If a line was changed, ignored, or made redundant, the options page
   says so against its line number.
5. **No build step and no dependencies.** The files in `src/` are exactly what the browser
   loads. Contributors need a text editor, not a toolchain.

## 2. How blocking works

Blocking is declarative. Each list entry is registered with the browser as a
`chrome.declarativeNetRequest` **dynamic rule**; the browser then enforces it natively. For
an ordinary page load no extension code has to run.

This is what satisfies goal 1: dynamic rules are stored by the browser, persist across
restarts and extension updates, and keep working while the service worker is terminated. The
worker's main job is to rewrite the rule set when the list changes.

### The second line

The rules match page loads that reach the browser's network layer. Two kinds of visit do not:

- **A site with a service worker of its own that answers for its pages**, from a cache or by
  fetching them itself. The page load ends in that worker. This is no corner case: large sites
  use one, and `tests/blocking.test.js` shows that the rule alone does nothing there.
- **A move within an open page.** Many sites change the address with `history.pushState` and
  load no page, so a rule for `reddit.com/r/all` never sees a click that leads there from
  `reddit.com`.

For these, `enforce` in `background.js` listens to `tabs.onUpdated`, looks the address up with
`findBlocking` and sends the tab to the Blocked page. The event names the address only when it is
a new one. A page that is loaded again brings just `status: "loading"`, so then the address is
that of the tab. The event wakes the worker when it
sleeps, and the host access that redirects need anyway is all it takes: no further permission.

It is a second line and not the mechanism. It acts after the address has changed, so the page
may show for an instant. On an overloaded computer the instant can be long, because the browser
hands the event to the worker late. Nothing in the worker can shorten that, as everything it asks
of the browser waits as well. The rules do not depend on it. The blocked address stays in the
history of the tab, but the browser passes over it on the way back when nobody has done anything on
the page. The second line also catches path entries on an unusual port, and paths written with
needless escapes such as `/%61` for `/a`, neither of which the pattern below matches.

A tab that already shows a site when it is put on the list is left alone until it is loaded again
or goes somewhere: what is typed there should not be lost. This needs a mark. A page that calls
`history.replaceState` without a new address, as many do by themselves while one reads or types,
causes the very events of a page that is loaded again, and the `webNavigation` permission would be
needed to be told the difference. But the browser drops what an extension has set on the toolbar
icon for a single tab when another document loads in it, and keeps it while the document stays. So
`leaveOpenPages` gives the icon in such a tab the address `popup.html#open` for its popup, which is
the same popup, and `enforce` leaves a tab alone that still has it. It is set at every sync, before
the rules.

A page may write to its history in the moment between a change of the list and the marks for it. So
each worker notes in the session store for which list it set the marks last, and while that is not
the current one `enforce` leaves alone what has no new address. The marks come before the rules, so
an open page that is loaded again before the rules are in force is caught by its missing mark. What
is left is the moment before the marks, which is as long as the browser takes to tell the worker of
the change. A page that is loaded again in it stays until the next time, because nothing tells it
from one that wrote to its history, and to throw that one out would lose what is typed there. Another
note says which list the worker synced last, for its next start. Each note is a fingerprint of the
list: two workers with a list of 5 MB would fill the store, and a sync that cannot note what it did
would pass for one that failed.

`tests/blocking.test.js` covers all of this but that moment, with pages that write to their history,
also while they are being listed, and pages that are loaded again.

### Alternatives that were rejected

| Approach | Why not |
|---|---|
| Blocking `webRequest` listeners | Removed from Manifest V3 for ordinary extensions. |
| `webNavigation.onBeforeNavigate` + `tabs.update` as the mechanism | Needs one more permission. Requires the worker to wake and respond before the page commits. It races the network, is inconsistent under load, and lets part of the page load first. |
| `declarativeNetRequest` static rulesets | Ship as JSON files inside the extension and cannot be edited at runtime, so they cannot hold a user-editable list. |
| A content script that hides or replaces the page | Runs after the request has already been made, so the site is still contacted. Defeats the point. |

### Why redirect rather than block

A `block` action produces the browser's generic "site can't be reached" error, which is
indistinguishable from a network fault. A `redirect` to the extension's own page can state
what happened and which list entry caused it.

The cost is a permission: `redirect` requires host access to the request URL, while `block`
does not. See [Permissions](#5-permissions).

`src/blocked.html` is therefore listed in `web_accessible_resources` with
`"matches": ["<all_urls>"]`. `use_dynamic_url` is deliberately left off: a per-session URL
would make the extension harder for a page to detect, but it also changes the redirect target
on every browser session, which `extensionPath` cannot express. Detectability is accepted —
the extension is not trying to hide.

The page names no icon of its own. After a redirect the browser keeps the icon of the page it
arrived at for every address on the way, so the bookmark of a blocked site would show the icon of
the extension until the site is opened again. It remembers icons by address, too: a page that
stops naming one still has the old one at the same address, which would then need another name.

## 3. Rule construction

Every entry becomes exactly one rule. Which of two shapes it takes depends only on whether
the entry has a path.

### Domain entries — `instagram.com`

```js
{
  id: 1,
  priority: 1,
  action: {
    type: "redirect",
    redirect: { extensionPath: "/src/blocked.html?entry=instagram.com" }
  },
  condition: {
    requestDomains: ["instagram.com"],
    resourceTypes: ["main_frame"]
  }
}
```

`requestDomains` matches a domain **and all of its subdomains** by definition. It is used in
preference to a `urlFilter` string because it has no pattern syntax to escape and cannot
accidentally match a lookalike such as `notinstagram.com`.

### Path entries — `reddit.com/r/all`

`requestDomains` cannot express a path, so these use a pattern:

```js
condition: {
  urlFilter: "||reddit.com/r/all^",
  isUrlFilterCaseSensitive: false,
  resourceTypes: ["main_frame"]
}
```

Reading the pattern:

- `||` anchors at the start of a domain name, so subdomains are included. This keeps path
  entries consistent with domain entries: `old.reddit.com/r/all` matches.
- `/r/all` is matched literally. It has to follow the host directly, so an address with a port,
  `reddit.com:8080/r/all`, does not match; [the second line](#the-second-line) catches it.
- `^` is the separator character — anything that is not a letter, digit, `_`, `-`, `.` or `%`
  — **and it also matches the end of the URL**.

That trailing `^` is what produces "this path and everything under it" exactly:

| URL | Matches | Why |
|---|---|---|
| `reddit.com/r/all` | yes | `^` matches the end of the URL |
| `reddit.com/r/all/` | yes | `^` matches `/` |
| `reddit.com/r/all/top` | yes | `^` matches `/` |
| `reddit.com/r/all?sort=new` | yes | `^` matches `?` |
| `reddit.com/r/allnew` | no | `n` is a letter, not a separator |
| `reddit.com/r/programming` | no | literal mismatch |

`isUrlFilterCaseSensitive` is set explicitly rather than left to the browser's default, which
has changed between Chromium versions. Matching case-insensitively over-blocks slightly
(`/Shop` is caught by `/shop`), which is the safe direction for a blocker.

### Scope

Both shapes restrict `resourceTypes` to `main_frame`. Only top-level navigations are blocked;
sub-resources are not. Blocking `facebook.com` therefore stops visits to the site but leaves
embedded widgets and "Log in with Facebook" buttons on unrelated sites working. Widening this
would turn a site blocker into a partial content blocker and break third-party pages in ways
that are hard to attribute.

### Rule identity

Rule ids are assigned consecutively from `1` in list order, and the whole set is rewritten on
every change rather than diffed. The list is small, `updateDynamicRules` is atomic, and a full
rewrite cannot drift out of sync the way an incremental update can.

## 4. The normalization pipeline

`parseBlocklist` in `src/blocklist.js` is the single definition of what a line means. Per
line, after trimming and skipping blanks and `#` comments:

| Step | Input | Output |
|---|---|---|
| Drop a comment behind the address | `example.com # why` | `example.com` |
| Refuse a wildcard, a space, a `,` or `;` at the end | `example.com/a - why` | line skipped, reported |
| Strip the scheme | `https://example.com/a` | `example.com/a` |
| Split at the first `/`, `\`, `?` or `#` | `example.com/a` | host `example.com`, path `/a` |
| Refuse an e-mail address | `someone@example.com` | line skipped, reported |
| Strip credentials and port from the host | `https://user:pw@example.com:8443` | `example.com` |
| Canonicalize the host | `WWW.Çiçek.com.` | `xn--iek-1lab.com` |
| Drop query and fragment from the path | `/a?b=1#c` | `/a` |
| Reject `urlFilter` metacharacters | `/a*b` | line skipped, reported |
| Canonicalize the path | `/ç` | `/%C3%A7` |
| Undo needless escapes | `/%61%2Fb` | `/a%2Fb` |
| Lowercase, drop trailing slashes | `/A/B/` | `/a/b` |

Some of these steps deserve explanation.

**A line that counts blocks what its writer meant.** `example.com/a - why` could be read as a path
with spaces in it. It would be a rule, counted by every surface, and block nothing, because nobody
goes to such an address. So the address has to stand alone: a space in it is refused, and so are a
`,` or `;` at its end, which come from lists written with separators. Cutting the line off at the space
was no way out: `/wiki/New York` would block `/wiki/New` without a word. Nothing real is lost, as the
address bar copies a space as `%20`. What follows a `?` or `#` is ignored anyway and may hold anything.
For the same reason `someone@example.com` is refused: it is an e-mail address, and blocking its whole
site would surprise. With a scheme before it, it is an address with a user name.

**Host canonicalization uses the URL parser, not a regular expression.** `new URL()`
lowercases the host and converts internationalized names to punycode, which is the form the
browser actually puts on the wire. The result is then validated strictly, label by label
(`LABEL_PATTERN`, which allows underscores because browsers open such hosts), because
`updateDynamicRules` rejects an entire batch if any single rule is malformed — one bad hostname
would otherwise disable every rule in the list. Validation is the guard that keeps that from
happening; see [Failure modes](#8-failure-modes).

A leading `www.` is dropped, since someone pasting `www.example.com` means the site rather
than that one subdomain, and rules cover subdomains regardless. The stripped result is
re-validated so the real domain `www.com` does not collapse to the bare TLD `com`.

It also stays where only the ending of a country would be left (`COUNTRY_ENDING_PATTERN`), or
`www.com.tr` would block every site in `com.tr`. An ending is taken to be a word for a kind of
owner that many countries use (`com`, `co`, `gov`, `ac` and so on) with a country code of two
letters. This is a rule of thumb in place of the Public Suffix List, which has thousands of lines
and would have to be kept up to date. It is wrong in both directions, and mildly so:

- It misses the endings of single countries (`web.tr`, `me.uk`), those with three parts
  (`city.kawasaki.jp`) and those of companies (`github.io`). There `www.` is dropped as everywhere
  else. Words such as `web` and `info` are left out on purpose: `web.de` is a site.
- Where a country does not use such an ending, a site may have that name. A line with `www.` then
  blocks only `www.` and what is below it. Written without `www.` it blocks all of it.

A name without a dot is refused: it is far more likely to be a typo than a site. So are IPv6
addresses, which are no names. Such pages exist all the same, `http://localhost` for one, and the
popup says there that the address cannot be put on the list, not that it is no web page.

The URL parser also reads `3.14` as the IPv4 address `3.0.0.14`. An address in numbers is
therefore accepted only as it was written.

**Path canonicalization also uses the URL parser**, for a specific reason: it is idempotent.
`encodeURI` is not — it re-encodes the `%` in an already-escaped path, turning `/a%20b` into
`/a%2520b` and producing a rule that can never fire. Feeding the path through `new URL()`
turns `/ç` into `/%C3%A7` and leaves `/a%20b` as it is. The base goes in front of the path instead of being
the second argument, because the parser would take a path that begins with `//` for a host.

The URL parser leaves escapes alone that are not needed, so `/%61` and `/a` stay different
although nearly every site gives the same page for both. `simplifyPath` undoes them, in the
entries and in the address that `findBlocking` looks up. `%2F`, `%3F`, `%23` and `%25` stay,
because they mean something else than the character, and so do the escapes of the
metacharacters below. A rule can only match one way to write a path, the plain one; the others
are left to [the second line](#the-second-line).

Metacharacters (`*`, `^`, `|`) are rejected **as typed**, before canonicalization. There is no
escape form for them in `urlFilter`, and browsers differ on whether they percent-encode them
on the way to the wire — so a rule built from one could silently never fire. Refusing the line
reports the problem instead of hiding it.

### Reported conditions

`parseBlocklist` returns warnings alongside entries. `severity: "error"` means the line was
skipped; `notice` means it was accepted with an adjustment worth knowing about.

| Code | Severity | Meaning |
|---|---|---|
| `invalid-host` | error | The host is not a usable hostname. |
| `space` | error | There is a space in the address: a remark without a `#`, or several addresses on a line. |
| `separator` | error | The address ends with a `,` or `;`. |
| `email` | error | An e-mail address, or a user name without a scheme before it. |
| `wildcard` | error | A `*` that is not needed. The note names the line to write instead. |
| `unsupported-path-character` | error | The path contains `*`, `^` or `\|`. |
| `invalid-path` | error | The path could not be parsed at all. |
| `rule-limit` | error | The browser takes no more rules; this line and those after it do not count. |
| `duplicate` | notice | An earlier line resolves to the same entry. |
| `credentials-dropped` | notice | What stood before an `@` was discarded. |
| `port-dropped` | notice | A port was discarded; the entry counts on every port. |
| `punycode` | notice | The browser writes the host in punycode, and so will the Blocked page. |
| `query-dropped` | notice | A query string or fragment was discarded. The note names what is blocked. |
| `no-path` | notice | A path was written but was empty, so the whole domain is blocked. |
| `redundant` | notice | A broader entry already covers this one. |

`redundant` covers whatever `findCovering` finds: an entry under a domain that is already
blocked outright, be it a path or a subdomain, and a path entry nested under a broader one, on
the same domain or on one above it. The rule is still created — this is
information, not an error.

## 5. Permissions

| Permission | Why it is needed |
|---|---|
| `declarativeNetRequest` | Registers and updates the blocking rules. |
| `storage` | Persists the list and the on/off switch. |
| `host_permissions: ["<all_urls>"]` | A `redirect` action requires host access to the request URL. A `block` action would not, but it cannot show the Blocked page. |

`<all_urls>` also makes the address of a tab readable, so the `tabs` permission is not
requested. The popup reads that of the active tab while it is open.
[The second line](#the-second-line) compares the address of a tab that goes somewhere or is loaded
again with the list, and those of all open tabs at every sync. None of them is kept.

Access to all sites would allow scripts in pages. There are none: no content script is
registered, and the `scripting` permission is not requested.

## 6. State and data flow

Two keys in `chrome.storage.local`, and nothing else is written there:

```js
{
  enabled: true,          // global switch
  blocklistText: "..."    // the raw text, exactly as typed
}
```

Storing the raw text rather than a parsed list is what makes comments, ordering and spacing
survive a round trip, and it means the stored format and the edited format are identical.

`chrome.storage.session`, which the browser holds in memory and empties when it ends, has what the
popup took off the list: the lines as they were written, with their place. *Put it back* and *Block
this site* restore them from there, with the comment behind the address. The popup cannot remember
them itself, because it closes as soon as one looks at the site. After a restart of the browser the
entry is added at the end, without its comment.

Data flows one way:

```
   popup  ─┐
           ├──▶  chrome.storage.local  ──▶  storage.onChanged  ──▶  service worker
 options  ─┘                                                              │
                                                                          ▼
                                                          declarativeNetRequest rules
```

Every UI surface writes to storage and nothing else. The storage listener is the only path
from a change to a rule update, which removes any need for message passing and any chance of
two writers disagreeing.

Whoever listens reads the storage after each change, and on a slow computer that takes a while. So
`onSettingsChanged` reports only the last of several quick changes, and the options page takes
nothing over while it writes its own text: what was read before that is older than the text, and
would pass for a change from elsewhere. It looks again once it is done.

The service worker also syncs when it starts and finds that the stored list is not the one it
synced last. On the first run of a session that is always so. That is not what keeps blocking
alive, since the rules themselves persist, but the badge does not. `chrome.storage.session` also
holds the fingerprint of the list that was synced last; the browser empties it when it starts and
when the extension is installed, updated, or switched off and on. The last of these has no event of
its own, which is why the worker looks there and does not rely on a listener. The worker of the private windows
also misses what changes while no such window is open. `runtime.onInstalled` and
`runtime.onStartup` only make the browser start the worker.

Rule updates are serialized through a promise chain in `background.js`. Two changes arriving
close together — saving the options page while the popup toggles the switch — would otherwise
interleave their read-then-write cycles and leave stale rules behind.

### Private windows

The manifest says `"incognito": "split"`. By default an extension's pages cannot open in a
private window, so a rule that redirects there ends on the browser's own error page
(`ERR_BLOCKED_BY_CLIENT`) and the visitor never learns which entry did it.

With it, a second service worker and a second set of pages run for the private windows. Each
worker gets the events of its own tabs, which is what `enforce` needs. Storage, rules and badge
are shared, so one list counts everywhere, but both workers sync after every change. The other
one may have added its rules between the read and the write in `syncRules`, and the browser
refuses an update that uses an id twice. That is why the ids to be added are also among those
to be removed. For a moment the slower worker may put back the list before the last one; its own
sync after the last change corrects that, and `enforce` catches a visit in between. Neither
worker can leave the job to the other: a browser that was started with a
private window may never have run the ordinary one.

`chrome.storage.local` is used rather than `sync` because it is the area Brave supports
without caveats and it has no per-item size limit worth worrying about here. The consequence
is that the list does not follow the user between devices.

## 7. Module reference

| File | Responsibility |
|---|---|
| `src/blocklist.js` | All parsing, normalization, validation, rule construction and the lookup of an address in the list, and the words for the number of rules. Touches no extension API, so it is tested without a browser. |
| `src/storage.js` | Typed wrapper over `chrome.storage`, with defaults and coercion. A corrupted store degrades to "block nothing", never to a crashed worker. |
| `src/background.js` | Service worker. Rewrites the dynamic rule set when the list or the switch changes; maintains the toolbar badge; blocks what the rules cannot see. |
| `src/popup.*` | Toolbar UI: the global switch, block/unblock for the current tab, entry point to the options page. It adds nothing that would not count: at the limit it says that the list is full. |
| `src/options.*` | The blocklist editor: live validation, notes on the lines (the first 1000, or a list of many thousand lines would freeze the page) and save. The list of features opens on it as a box. |
| `src/blocked.*` | The page a blocked navigation lands on. Its address names the entry; the storage tells whether that still blocks. |
| `src/theme.css` | Colours, font and controls shared by all three surfaces, light and dark. |

The look and the words follow the other Simple programs, Simple Markdown Editor and Simple
Video Player: their colours, JetBrains Mono, square controls, headings, a bar 40 units high and titles in
the form `subject - program`. Like them it is in English only, has no settings, and has one key
for one job, which cannot be changed. The words stand where they are used, in the pages and in the
code. What the others have and this one does not comes from being an extension: the browser owns
the window and the menu.

Three UI decisions are load-bearing rather than cosmetic:

- **The list of features is a box on the options page**, not modal: it stands for the separate
  window of the other programs, so the blocklist stays usable behind it. It opens below the bar,
  where the button that closes it stays within reach. `F1` and `Ctrl+S` need `preventDefault`, or
  the browser acts on them too: `F1` opens its page of help. A key held down counts once, and
  closing gives the focus back. The S is known by its character or its `keyCode`: on a Russian or
  a Greek keyboard the character is another letter, and the browser would open its own dialog for
  saving the page. A key that the list of features does not name does nothing, so none of them
  works with Shift: `Ctrl+Shift+S`, for one, is Edge's own for a picture of the page.
- **On a site, the popup only acts on the whole domain.** Path rules are authored on the options
  page, where the entire list is visible, so the popup never has to guess which of several
  overlapping rules the user meant. When there are rules for a part of the site, on it or on a domain
  above or below it, the popup says so rather than silently ignoring them. On the Blocked page there
  is nothing to guess: the address names the entry that did it, and the popup removes that one, be it
  a domain or a path, and puts it back. When a broader entry is left, the page and the popup both name
  that one, which `findStanding` finds for them.
- **The Blocked page has no way out.** No unblock button, no timer, no link to the list.
  Making the exit one click away from the thing being blocked would defeat the friction the
  extension exists to create. The list remains reachable from the toolbar. The page stays when
  its entry is taken off the list or blocking is switched off, and loading it again leads nowhere
  else. It read nothing from the storage once, and then went on saying that the entry is on the
  list. What it says has to be true, so now it looks there, follows changes, and says "Not blocked",
  still without a link. When a broader entry blocks the same place, it names that one.

## 8. Failure modes

| Situation | Behavior |
|---|---|
| A malformed hostname reaches `updateDynamicRules` | The entire batch is rejected and the previous rules stay in place — stale, not absent. Strict hostname validation in `blocklist.js` exists to prevent this; treat any change to it as security-relevant. |
| The browser refuses the rules all the same | The badge shows `!` and the worker logs the error. |
| The list has more than `MAX_RULES` entries | `parseBlocklist` leaves out what is past the limit and reports the first such line. The popup does not add one more, and says that the list is full. The limit is 5000, that of rules that redirect (`MAX_NUMBER_OF_UNSAFE_DYNAMIC_RULES`), not the 30,000 of `MAX_NUMBER_OF_DYNAMIC_RULES`. |
| The storage returns junk | `getSettings` coerces it to defaults, value by value; an empty list blocks nothing. |
| The storage cannot be read | `getSettings` fails, because defaults would pass for an empty list. The worker logs it and leaves the rules as they are. The options page says that the list could not be read and locks the field, so nothing is written over it. The popup says that something went wrong and shows no switch, no number and no button, because it cannot know what they should say. Both fill in the rest with the next change of the list or the switch that can be read. The Blocked page keeps the words it opened with. |
| The service worker is terminated | Blocking is unaffected; rules live in the browser. |
| The extension folder is moved, renamed or deleted | The browser disables the extension. Loaded again from another path it has another id and so an empty store. This is inherent to unpacked installation. |
| The user disables the extension | Everything stops. There is no protection against this and none is intended — see [Non-goals](#9-non-goals). |

## 9. Non-goals

These are decisions, not gaps. Please read this section before proposing a change that
crosses one of them.

- **Tamper resistance.** No password, no timed lockout, no way to make the extension hard to
  remove. Simple Site Blocker adds friction to an automatic habit; it is not an enforcement tool, and
  building it into one would change what it is.
- **Allowlists and exceptions.** There is no way to block a domain but permit one path under
  it. Rules never need priorities, and every entry can be understood on its own.
- **Wildcards and regular expressions.** Rejected explicitly rather than partially supported.
- **Scheduling, quotas and usage statistics.** Out of scope.
- **Settings, other languages and keys to choose.** Left out to keep it simple: what there would be
  to set is either right as it is or the browser's to decide, like the theme.
- **Sub-resource blocking.** See [Scope](#3-rule-construction).
- **Anything that phones home.** No analytics, no remote lists, no update checks.

## 10. Testing

### Automated

```bash
node --test
```

No framework and no dependencies, only the test runner of Node.

- `tests/blocklist.test.js` covers the parser, the rules and the lookup, without a browser.
- `tests/blocking.test.js` loads the extension into a real browser and covers what depends on
  it: domain and path entries, ports, sites with service workers, pages that were open before,
  moves within a page, embedded content, the switch, the limit, the badge and the Blocked page.
- `tests/pages.test.js` does the same for the options page and the popup, with real keys and
  clicks, and for both when the storage cannot be read.
- `tests/private.test.js` allows the extension in private windows and covers the Blocked page,
  the popup and the options page there, and the two workers writing the rules at once.
- `tests/restart.test.js` closes the browser and starts it again: the tabs that come back, the
  list, the rules and the badge.

The last four run at the same time, each with a browser of its own, and are skipped where none is
found; `SSB_BROWSER` names one. `tests/use-browser.js` has what the first three of them share. A test
that says that a page stays open waits until the worker is done with the visit, and not for a time:
on a busy computer the worker hears of it late, and the test would pass for nothing.

`tests/browser.js` starts the browser, headless, with a profile of its own that is deleted
afterwards, also when the run is broken off. A run that is killed cannot do that; the next one
deletes what it left, which it knows by the process id in the name of the folder. Every host
name leads to a web server in the test itself, so nothing goes out to the network. The names end
in `.test` because browsers insist on `https` for many real ones.

### Manual

What the tests do not cover:

- [ ] The popup looks right in the real toolbar, in both themes

`node tests/pictures.js <folder>` draws every page in both themes, to look them over after a change
of the look.

## 11. Extending the extension

**Keeping one more thing in the storage.** Add it to `DEFAULT_SETTINGS` in `storage.js` with
coercion in `getSettings`, then a setter. `onSettingsChanged` reports every key of
`DEFAULT_SETTINGS`, so the worker and the open pages learn of it.

**Adding a new kind of entry.** Extend `parseLine` to produce it and `buildCondition` to turn
it into a rule condition, and `findCovering` to look it up: the last two have to agree. Add
cases to `tests/blocklist.test.js` for the new shape, for its normalization, and for how it
interacts with `findRedundantEntries`, and to `tests/blocking.test.js` for what the browser
makes of it.
Update the list of features in `options.html` and the table in the README in the same change.

**Changing rule ids or the redirect target.** The ids come from `buildRules`, the target from
`blockedPagePath`, which `enforce` uses too. The redirect carries the entry key in its query
string, so the Blocked page can name what blocked it; keep `encodeURIComponent` on it.

**Regenerating the icons.** `assets/icon.svg` is the source, drawn to the same measures as the
icons of the other Simple programs. The PNGs are checked in because Chromium does not accept SVG
for extension icons. `node tests/pictures.js` draws them again, and the pictures of the README
with them.
