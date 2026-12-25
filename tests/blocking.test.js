/**
 * Tests of blocking in a real browser: what the browser makes of the rules, the visits the
 * rules never see, the badge on the icon and the Blocked page.
 *
 * Run with:  node --test tests/blocking.test.js
 * It needs Brave, Chrome or Edge; `SSB_BROWSER=<path>` names another one. Without any it is
 * skipped. Nothing shows on the screen and nothing goes out to the network.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { MAX_RULES } from "../src/blocklist.js";
import { findBrowser, until } from "./browser.js";
import { useBrowser } from "./use-browser.js";

/** What the service workers of the sites do with a page load. */
const WORKERS = {
  "fetches.test": "event.respondWith(fetch(event.request))",
  "answers.test": `event.request.mode === "navigate" && event.respondWith(
    new Response("<title>its own</title>", { headers: { "content-type": "text/html" } }))`
};

/** Requests that reached the web server. */
const served = [];

function serve(request, response) {
  const { host } = request.headers;
  served.push(host + request.url);

  if (request.url === "/worker.js") {
    response.setHeader("content-type", "text/javascript");
    response.end(`
      addEventListener("install", () => skipWaiting());
      addEventListener("activate", (event) => event.waitUntil(clients.claim()));
      addEventListener("fetch", (event) => { ${WORKERS[host]} });`);
    return;
  }

  if (request.url === "/icon.svg") {
    response.setHeader("content-type", "image/svg+xml");
    response.end('<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" fill="#0000ff"/></svg>');
    return;
  }

  response.setHeader("content-type", "text/html");
  response.end(`<title>${host}</title><link rel="icon" href="/icon.svg">`);
}

describe("blocking", { skip: !findBrowser() && "no browser found" }, () => {
  const use = useBrowser(serve, Object.keys(WORKERS).map((host) => `http://${host}`));
  const { badge, block, blockedBy, read, store, stored, synced, text, watch } = use;
  const rules = () => use.options.run("chrome.declarativeNetRequest.getDynamicRules().then((all) => all.length)");

  it("blocks a domain with its subdomains and pages, and nothing that looks like it", async () => {
    await block("blocked.test\nmy_site.example.test\n192.168.1.10");
    served.length = 0;

    for (const url of [
      "http://blocked.test/",
      "http://www.blocked.test/",
      "http://m.blocked.test/inbox?utm=1",
      "http://blocked.test:8080/a"
    ]) {
      assert.equal(await blockedBy(url), "blocked.test", url);
    }
    assert.equal(await blockedBy("http://my_site.example.test/"), "my_site.example.test");
    assert.equal(await blockedBy("http://192.168.1.10/x"), "192.168.1.10");
    // By the rules, before anything is asked of the site, and not by the worker afterwards.
    assert.deepEqual(served.filter((request) => /blocked\.test|my_site/.test(request)), []);
    assert.equal(await blockedBy("http://notblocked.test/"), null);
    assert.equal(await blockedBy("http://blocked.test.example/"), null);
  });

  it("blocks a path with everything under it, and leaves the rest open", async () => {
    await block("parts.test/r/all\nparts.test//two\nparts.test/a%20b");
    served.length = 0;

    for (const end of ["/r/all", "/r/all/", "/r/ALL/top", "/r/all?sort=new"]) {
      assert.equal(await blockedBy(`http://old.parts.test${end}`), "parts.test/r/all", end);
    }
    assert.equal(await blockedBy("http://parts.test//two/x"), "parts.test//two");
    assert.equal(await blockedBy("http://parts.test/a%20b"), "parts.test/a%20b");
    assert.deepEqual(served.filter((request) => request.includes("parts.test")), []);
    for (const end of ["/", "/r/allnew", "/r/other", "/two"]) {
      assert.equal(await blockedBy(`http://parts.test${end}`), null, end);
    }
  });

  it("goes on with the other lines when one of a stored list is refused", async () => {
    // Such lines counted once. They may stand in the list of somebody who updates.
    const list = "one.test\nparts.test/r/all - why\nparts.test/r/pics, more\nsomeone@mail.test\n*.star.test\nparts.test/a%20b # why\ntwo.test\n";
    await block(list, 3);
    for (const [url, entry] of [
      ["http://one.test/", "one.test"],
      ["http://parts.test/a b", "parts.test/a%20b"],
      ["http://two.test/", "two.test"],
      ["http://parts.test/r/all", null],
      ["http://mail.test/", null],
      ["http://star.test/", null]
    ]) {
      assert.equal(await blockedBy(url), entry, url);
    }
    assert.equal(await stored("blocklistText"), list);
    assert.equal(await use.options.run(`document.getElementById("blocklist").value`), list);
    const lines = await use.options.run(`[...document.querySelectorAll(".note--error .note__line")].map((line) => line.textContent)`);
    assert.deepEqual(lines, ["Line 2", "Line 3", "Line 4", "Line 5"]);
  });

  it("blocks an address with Turkish letters", async () => {
    await block("çiçek.test\nparts.test/şeker/ığdır");
    assert.equal(await blockedBy("http://www.çiçek.test/"), "xn--iek-1lab.test");
    assert.equal(await blockedBy("http://parts.test/şeker/ığdır/1"), "parts.test/%c5%9feker/%c4%b1%c4%9fd%c4%b1r");
    assert.equal(await blockedBy("http://parts.test/seker"), null);
  });

  it("blocks a path on any port and however it is written", async () => {
    await block("parts.test/r/all");
    for (const url of ["http://parts.test:8080/r/all", "http://parts.test/r/%61ll", "http://parts.test/%72/all/top"]) {
      await use.site.go(url);
      const now = await until(use.site.where, (where) => where.startsWith("chrome-extension:"));
      assert.match(now, /entry=parts\.test%2Fr%2Fall$/, url);
    }
    assert.equal(await blockedBy("http://parts.test/r/%62ll"), null);
  });

  for (const host of Object.keys(WORKERS)) {
    it(`blocks a site whose own service worker stands in between (${host})`, async () => {
      await block("", 0);
      await use.site.go(`http://${host}/`);
      await use.site.run(`navigator.serviceWorker.register("/worker.js")
        .then(() => navigator.serviceWorker.ready).then(() => 1)`);
      assert.ok(await until(() => use.site.run("navigator.serviceWorker.controller !== null")));

      await block(host);
      await use.site.go(`http://${host}/again`);
      assert.match(await until(use.site.where, (url) => url.startsWith("chrome-extension:")), new RegExp(`entry=${host}$`));
    });
  }

  for (const host of Object.keys(WORKERS)) {
    it(`leaves an open page of it alone until it is loaded again (${host})`, async () => {
      await block("", 0);
      const page = `http://${host}/open`;
      await use.site.go(page);
      await use.site.run(`navigator.serviceWorker.register("/worker.js")
        .then(() => navigator.serviceWorker.ready).then(() => 1)`);
      assert.ok(await until(() => use.site.run("navigator.serviceWorker.controller !== null")));

      await block(host);
      const worker = await watch();
      // Sites do this by themselves, and to the browser it is the beginning of a load as well.
      for (let count = 1; count <= 3; count += 1) {
        await use.site.run(`history.replaceState({ count: ${count} }, ""), 1`);
        assert.equal(await worker.settled(page, count), page);
      }

      await use.site.send("Page.reload");
      assert.match(await until(use.site.where, (url) => url.startsWith("chrome-extension:")), new RegExp(`entry=${host}$`));
    });
  }

  it("leaves an open page alone that writes to its history while it is being listed", async () => {
    // With a long list the worker takes its time.
    const list = Array.from({ length: 3000 }, (_, index) => `s${index}.test`).join("\n") + "\nopen.test";
    for (let round = 0; round < 4; round += 1) {
      await block("", 0);
      await use.site.go("http://open.test/");
      await block("", 0); // The worker has heard of the visit then.
      const worker = await watch();
      // The browser ignores more than 200 of these in ten seconds.
      const writing = use.site.run(`new Promise((done) => {
        let count = 0;
        const timer = setInterval(() => {
          history.replaceState({ count }, "");
          if (++count === 40) done(clearInterval(timer));
        }, 4);
      })`);
      await store({ blocklistText: list });
      await synced(list);
      await writing;
      assert.equal(await worker.settled("http://open.test/", 40), "http://open.test/");
    }
  });

  it("blocks an open page that is loaded again before the rules of a new list are in force", async () => {
    const list = Array.from({ length: 3000 }, (_, index) => `s${index}.test`).join("\n") + "\nopen.test";
    // The worker is in the middle of its work when the pages it leaves open are marked.
    for (let round = 0; round < 3; round += 1) {
      await block("", 0);
      await use.site.go("http://open.test/");
      await block("", 0);
      const marked = `new Promise((done) => chrome.storage.session.onChanged.addListener((changes) => "marked for synced" in changes && done(1)))`;
      const told = use.options.run(marked);
      await store({ blocklistText: list });
      await told;
      await use.site.send("Page.reload");
      assert.match(await until(use.site.where, (url) => url.startsWith("chrome-extension:")), /entry=open\.test$/);
      await synced(list);
    }
  });

  it("blocks a path that a site goes to without loading a page", async () => {
    await block("parts.test/r/all");
    assert.equal(await blockedBy("http://parts.test/"), null);
    await use.site.run(`history.pushState({}, "", "/r/other")`);
    await use.site.run(`history.pushState({}, "", "/r/all/top")`);
    assert.match(await until(use.site.where, (url) => url.startsWith("chrome-extension:")), /entry=parts\.test%2Fr%2Fall$/);
  });

  it("blocks a page that comes back without being loaded", async () => {
    await block("", 0);
    await use.site.go("http://back.test/");
    await use.site.go("http://other.test/");
    await block("back.test");
    served.length = 0;
    await use.site.run("history.back(), 1");
    assert.match(await until(use.site.where, (url) => url.startsWith("chrome-extension:")), /entry=back\.test$/);
    assert.deepEqual(served.filter((request) => request === "back.test/"), []);
  });

  it("blocks when its worker sleeps", async () => {
    await block("blocked.test\nparts.test/r/all");
    for (const [url, entry] of [["http://blocked.test/", "blocked.test"], ["http://parts.test/r/%61ll", "parts.test/r/all"]]) {
      await use.site.go("http://other.test/");
      await use.browser.sleep();
      await use.site.go(url);
      const now = await until(use.site.where, (where) => where.startsWith("chrome-extension:"));
      assert.equal(new URL(now).searchParams.get("entry"), entry, url);
    }
  });

  it("leaves what other sites embed alone", async () => {
    await block("blocked.test");
    await use.site.go("http://other.test/");
    await use.site.run(`new Promise((done) => {
      const frame = document.createElement("iframe");
      frame.onload = done;
      frame.src = "http://blocked.test/embedded";
      document.body.append(frame);
    }).then(() => 1)`);
    assert.ok(served.includes("blocked.test/embedded"));
  });

  it("can be switched off and on again", async () => {
    await block("blocked.test\nparts.test/r/all");
    await store({ enabled: false });
    assert.equal(await until(badge, (now) => now === "off"), "off");
    assert.equal(await blockedBy("http://blocked.test/"), null);
    const worker = await watch();
    await use.site.run(`history.pushState({}, "", "/x")`);
    assert.equal(await worker.settled("http://blocked.test/x"), "http://blocked.test/x");

    await store({ enabled: true });
    assert.equal(await until(badge, (now) => now === "2"), "2");
    assert.equal(await blockedBy("http://blocked.test/"), "blocked.test");
  });

  it("keeps blocking when the list is longer than the browser allows", async () => {
    await block(Array.from({ length: MAX_RULES + 1 }, (_, index) => `site${index}.test`).join("\n"), MAX_RULES);
    assert.equal(await rules(), MAX_RULES);
    assert.equal(await blockedBy("http://site0.test/"), "site0.test");
  });

  it("names the entry on the Blocked page", async () => {
    await block("parts.test/r/all");
    await blockedBy("http://parts.test/r/all");
    const title = () => use.site.run("document.title");
    assert.equal(await until(title, (now) => now.startsWith("parts")), "parts.test/r/all - Simple Site Blocker");
    assert.equal(await text(use.site, "rule"), "parts.test/r/all");

    // Without an entry it is only an address.
    await use.site.go(use.browser.address("src/blocked.html"));
    assert.equal(await title(), "Blocked - Simple Site Blocker");
    assert.equal(await text(use.site, "rule"), "This address");
    await use.site.run(`globalThis.errors = [];
      console.error = (...all) => errors.push(all.join(" "));
      globalThis.told = new Promise((done) => chrome.storage.onChanged.addListener(() => done(1))); 0`);
    await store({ enabled: false });
    await use.site.run("told");
    await read(use.site);
    assert.deepEqual(await use.site.run("errors"), []);
  });

  it("says on the Blocked page when the entry blocks no more", async () => {
    const list = "wide.test\nwide.test/a\nparts.test/a";
    const says = async (expected) => {
      const now = () => use.site.run(`["title", "rule", "state", "footnote"].map((id) => document.getElementById(id).textContent).join(" | ")`);
      assert.equal(await until(now, (text) => text === expected), expected);
    };
    const usual = "To change the list, open Simple Site Blocker from the browser's toolbar.";
    const open = "Type its address to open it.";

    await block(list);
    assert.equal(await blockedBy("http://parts.test/a"), "parts.test/a");
    await says(`Blocked | parts.test/a | is on your blocklist. | ${usual}`);
    // It follows what changes while it is open.
    await store({ enabled: false });
    await says(`Not blocked | parts.test/a | is on your blocklist, but blocking is off. | ${open}`);
    await store({ enabled: true });
    await says(`Blocked | parts.test/a | is on your blocklist. | ${usual}`);
    await store({ blocklistText: "wide.test" });
    await says(`Not blocked | parts.test/a | is no longer on your blocklist. | ${open}`);
    // And knows it when it is loaded again.
    await use.site.send("Page.reload");
    await until(() => use.site.run("document.readyState === 'complete'").catch(() => false));
    await says(`Not blocked | parts.test/a | is no longer on your blocklist. | ${open}`);

    // What another entry blocks as well is not open.
    await use.site.go(use.browser.address("src/blocked.html?entry=wide.test%2Fa"));
    await says(`Blocked | wide.test | is on your blocklist. | ${usual}`);
    // Of what is no entry nothing is known.
    await use.site.go(use.browser.address("src/blocked.html?entry=nonsense"));
    await read(use.site);
    await says(`Blocked | nonsense | is on your blocklist. | ${usual}`);
  });

  it("leaves the icon that the browser keeps of a site alone", async () => {
    await block("", 0);
    // Where the bookmarks take their icons from. The red, green and blue in the middle of it, and whether there is one.
    const bookmarks = await use.browser.open("chrome://bookmarks/");
    const kept = (page) => bookmarks.run(`new Promise((done) => {
      const image = new Image();
      image.onload = () => {
        const context = new OffscreenCanvas(16, 16).getContext("2d");
        context.drawImage(image, 0, 0, 16, 16);
        done(context.getImageData(8, 8, 1, 1).data.join());
      };
      image.src = "chrome://favicon2/?size=16&scaleFactor=1x&allowGoogleServerFallback=0&pageUrl=" + encodeURIComponent("${page}") + "&again=" + Math.random();
    })`);

    const known = "http://icon.test/", unknown = "http://never.icon.test/";
    await use.site.go(known);
    assert.equal(await until(() => kept(known), (now) => now === "0,0,255,255"), "0,0,255,255");
    const none = await kept(unknown);

    await block("icon.test");
    for (const page of [known, unknown]) {
      assert.equal(await blockedBy(page), "icon.test");
      await sleep(1000); // The browser fetches an icon after the page.
    }
    assert.equal(await kept(known), "0,0,255,255");
    assert.equal(await kept(unknown), none);
  });

  it("shows its badge again after being switched off and on in the browser", async () => {
    await block("a.test\nb.test");
    const extensions = await use.browser.open("chrome://extensions/");
    await extensions.run(`chrome.management.setEnabled("${use.browser.id}", false)`);
    // As fast as a person can be. Within milliseconds and on a busy computer the browser
    // sometimes never starts the worker again; the rules stay, but no code of ours runs.
    await sleep(1000);
    await extensions.run(`chrome.management.setEnabled("${use.browser.id}", true)`);
    // Its own pages were closed with it.
    await use.openTabs();
    assert.equal(await until(badge), "2");
    assert.equal(await blockedBy("http://a.test/"), "a.test");
  });
});
