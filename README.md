# Simple Site Blocker

<img src="assets/icon128.png" width="96" align="right" alt="">

A small browser extension that blocks the sites on a plain-text list. Made for Brave, and works in any browser built on
Chromium: Chrome, Edge, Vivaldi, Opera.

![The page that takes the place of a blocked site](docs/screenshot.png)

One line, one site:

```
instagram.com
x.com
news.ycombinator.com

# Block only part of a site
reddit.com/r/all
```

- **Blocks whole sites.** `instagram.com` covers the domain, every subdomain (`www.instagram.com`, `m.instagram.com`) and every
  page on it (`/inbox`, `/direct/t/123`).
- **Blocks parts of sites.** `reddit.com/r/all` blocks that section and everything under it, while the rest of the site stays
  open.
- **Says why.** The page that opens instead names the entry on your list that did it.
- **One click to turn off** in the toolbar, and one to turn on again.
- **Stays out of the way.** Only the pages you go to are blocked. What other sites embed keeps working, so pages do not break
  in odd ways.
- **Private.** No accounts, no servers, no telemetry, no subscription.
- Light or dark, like the browser.

## Installing

There is no store listing. The browser loads the extension from a folder:

1. Download `SimpleSiteBlocker-<version>.zip` from the [latest release](../../releases/latest) and unzip it, or clone this
   repository.
2. **Put the folder somewhere permanent**, in your documents for example. The browser reads the extension from there every
   time, and deleting, moving or renaming the folder later disables it.
3. Open `brave://extensions` (`chrome://extensions` in Chrome).
4. Turn on **Developer mode**, top right.
5. Click **Load unpacked** and choose the folder with `manifest.json` in it.
6. Pin Simple Site Blocker to the toolbar, so that the switch is one click away.

- **Developer mode has to stay on.** Brave and Chrome switch off every extension that was loaded from a folder when it is
  switched off, and on again when it is on again. Edge leaves them on.
- **Brave's Safety Check** lists the extension with "Brave can't verify where this extension comes from", as it does with every
  one from a folder. The `⋮` menu beside that notice dismisses it. The bin beside it does not: it removes the extension.
- **Private windows** are not covered until you allow it: *Details > Allow in Private* (*Allow in Incognito* in Chrome) on the
  extension's card. They use the same list, and what you change there counts everywhere.
- **To update**, replace what is in the folder and press *Reload* on the extension's card. Your list stays.
- **If the folder has a new name or place**, the browser takes it for another extension, with an empty list. Copy your list out
  of the old one first, then load the folder again.

Without Developer mode it would have to be in the Chrome Web Store, which asks for a registration fee.

## Keys

| Key | What it does |
|---|---|
| `Ctrl+S` | Saves the list |
| `F1` | Opens and closes the list of features. `Esc` closes it too |

They work on the page of the blocklist, also while you type. They are fixed and cannot be changed. In the popup, the space bar
works the switch, as on any web page.

To open the popup with a key, give it one at `brave://extensions/shortcuts` (`chrome://extensions/shortcuts` in Chrome).

The list of features tells what the extension can do and names its keys. The *i* at the top right of the page
opens it as well, and the page stays usable behind it.

![The features](docs/features.png)

## The popup

<img src="docs/popup.png" alt="The popup in the toolbar" width="340">

- The switch turns all blocking on and off. While it is off, the badge on the icon reads `off`.
- *Block this site* puts the domain of the current tab on the list. On a site that is there already it reads *Unblock this
  site*, and on the page that says *Blocked* it removes the rule that did it. A page that is open stays until you reload it or
  go somewhere from it.
- The page that says *Blocked* stays when its rule is gone or blocking is off, and then says *Not blocked*. Type the address to
  open the site.
- What was taken off can be put back with the same button. Until you close the browser the line comes back as it was, in its
  place and with the comment behind it.
- When only a part of the site is on the list, it says so.
- When the list is full, it says so and adds nothing.
- The badge shows how many rules are active. A `!` means that the browser did not accept the rules.
- *Edit blocklist* opens the whole list.

## The blocklist

![The blocklist, with notes on two of its lines](docs/blocklist.png)

| You write | What is blocked |
|---|---|
| `example.com` | The whole site: every subdomain and every page |
| `example.com/shop` | `/shop` and everything under it, nothing else on the site |
| `# a comment` | Nothing. Comments and empty lines are ignored. A comment can also follow an address |

Changes count the moment you press *Save*. No reload, no restart.

- **`https://` and `www.` make no difference.** An address can be pasted as it is: `https://www.example.com/` and `example.com`
  mean the same. Only where nothing but the ending of a country would be left does `www.` stay: `www.com.tr` does not block every
  site in `com.tr`.
- **Some addresses cannot be on the list**: `localhost`, names without a dot such as `http://router`, and IPv6 addresses such as
  `[::1]`. An address like `192.168.1.10` can.
- **Subdomains are always included.** `m.example.com` can be blocked alone, but not left open while `example.com` is blocked.
- **It does not matter how a path is written.** `/%61rt` is another way to write `/art`, and both are blocked.
- **What follows a `?` is ignored.** `example.com/search?q=cats` is read as `example.com/search` and blocks every search there.
- **A port is ignored**: `example.com:8080` is read as `example.com`.
- **A comment needs its `#`.** `example.com/shop - why` is reported and skipped, as an address has no space in it. One that belongs
  to a path is written `%20`, as the browser copies it.
- **An e-mail address is no site.** `someone@example.com` is reported and skipped.
- **A path ends at a boundary.** `example.com/art` blocks `/art` and `/art/x`, but not `/article`.
- **Capital letters make no difference** in a path: `/Shop` and `/shop` are the same rule.
- **There are no wildcards**, and none are needed: `*.example.com` is reported and skipped, with what to write instead.
- **5000 rules at most.** That is the browser's limit. The page says from which line on nothing is blocked.

Beside the list stands what there is to say about it, each note with its line: an address that cannot be read, a rule
that another line covers already, a part that was left out. A red one means that the line does not count. The first 1000
are shown, and how many more there are. While there is nothing to say, the list has the whole width. A `●` in the title
of the tab means that there is something to save.

## Not there

**It is not a lock.** An extension can be switched off on the browser's own page with a few clicks, and this one has no
password. It adds *friction*: enough to interrupt a habit, not enough to stop a decision. If you need something you cannot
undo on your own, this is the wrong tool.

It is also not:

- a blocker of content or ads: it blocks the addresses you list and nothing else;
- a tool for parents or employers: it reports nothing, cannot be managed from elsewhere and does not hide;
- a blocker of trackers: your browser has shields for that;
- a proxy or firewall: it works only in the browser it is installed in.

Left out on purpose, to keep it simple: settings, languages other than English, keys of your own, schedules, statistics and
exceptions within a blocked site.

## Privacy

It makes no network requests of any kind: no analytics, no crash reports, no remote configuration. Your list never leaves the
browser. The list and the position of the switch are kept in the browser's own storage for extensions, on your computer. What you
take off the list in the popup is remembered there too, until you close the browser.

It asks for access to all sites, because the browser demands that of an extension that shows a page of its own in place of
another. It never reads or changes what is on a page. It does see the address of a tab that goes somewhere or is loaded again,
and those of the open tabs when the browser starts and when your list or the switch changes. It compares
them with your list on the spot and keeps nothing of them.
[`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) says exactly how.

## Building

There is nothing to build: the files in this repository are what the browser loads. No dependencies, no bundler.

## How it works

- `src/blocklist.js` says what a line means and turns the entries into rules for the browser.
- `src/background.js` hands those rules over whenever the list changes. The browser enforces them by itself, also while the
  extension sleeps. The same file catches the visits that never reach the rules: sites that answer from a service worker of
  their own, moves within an open page, and addresses written in another way.
- `src/popup.*`, `src/options.*` and `src/blocked.*` are the popup, the page of the blocklist and the page shown in place of a
  blocked site. `src/theme.css` has the colors and the font they share.
- `src/storage.js` keeps the list and the position of the switch.
- `manifest.json` is what the browser reads first, `assets` has the icons and `fonts` the font.

[`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) explains why blocking is built the way it is, which limits are deliberate and
what is out of scope. Please read it before you contribute; contributions are welcome.

## Tests

They need Node 18 or newer, and Brave, Chrome or Edge for the ones in a browser. That browser is headless with a profile of its
own, so nothing shows on the screen and you can go on working.

```bash
node --test                                 # all of them
node --test tests/blocklist.test.js         # what a line means, and the rules
node --test tests/blocking.test.js          # blocking in a real browser; SSB_BROWSER=<path> chooses which
node --test tests/pages.test.js             # the page of the blocklist and the popup, with real keys and clicks
node --test tests/private.test.js           # the same browser with a private window
node --test tests/restart.test.js           # the browser closed and started again
node tests/pictures.js                      # draws the icons and the pictures of this file again
```

`tests/app.json` tells scripts that check several such apps what to expect of this one.

## Licence

Simple Site Blocker is free software: you can redistribute it and/or modify it under the terms of the
[GNU General Public License](LICENSE) as published by the Free Software Foundation, either version 3 of the License, or
(at your option) any later version. It comes without any warranty.

Its letters are [JetBrains Mono](https://www.jetbrains.com/lp/mono/), under the SIL Open Font License 1.1, which is beside them in
`fonts/LICENSE-JetBrainsMono.txt`.
