/**
 * Tests of the extension in a private window, in a real browser that allows it there.
 *
 * Run with:  node --test tests/private.test.js
 * It needs Brave, Chrome or Edge; `SSB_BROWSER=<path>` names another one. Without any it is
 * skipped. Nothing shows on the screen and nothing goes out to the network.
 */

import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { findBrowser, until } from "./browser.js";
import { useBrowser } from "./use-browser.js";

function serve(request, response) {
  response.setHeader("content-type", "text/html");
  response.end(`<title>${request.headers.host}</title>`);
}

describe("a private window", { skip: !findBrowser() && "no browser found" }, () => {
  const use = useBrowser(serve);
  const { badge, block, store, stored, synced, text, watch } = use;

  /** Two tabs of the private window: one for the sites and one for the extension's pages. */
  let site;
  let page;

  /** Open a private window with two empty tabs. */
  const openPrivate = () =>
    use.browser.opened(
      () =>
        use.options.run(`chrome.windows.create({ incognito: true, url: ["about:blank", "about:blank"] })
          .then(() => 1)`),
      2
    );

  before(async () => {
    const extensions = await use.browser.open("chrome://extensions/");
    await extensions.run(`(async () => {
      // Without developer mode the browser switches off what was not installed from a store.
      await chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true });
      // The browser starts the extension again to allow it there, so fast that on a busy computer
      // the new worker may stay deaf for a long time. While it is off, there is none to start.
      await chrome.management.setEnabled("${use.browser.id}", false);
      await chrome.developerPrivate.updateExtensionConfiguration({
        extensionId: "${use.browser.id}",
        incognitoAccess: true
      });
      await new Promise((done) => setTimeout(done, 1000));
      await chrome.management.setEnabled("${use.browser.id}", true);
    })()`);
    // The extension starts again, and its pages are closed with it.
    await until(use.options.where, (where) => where === "");
    await until(() =>
      extensions.run(`chrome.management.get("${use.browser.id}").then(({ enabled }) => enabled)`)
    );
    await use.openTabs();

    [site, page] = await openPrivate();
    await page.go(use.browser.address("src/options.html"));
    assert.ok(await page.run("chrome.extension.inIncognitoContext"));
    use.private = page;
  });

  // Both workers note there what they synced. Two lists of 5 MB would fill it as this does.
  it("needs next to no room in the session store", async () => {
    await use.options.run(`chrome.storage.session.set({ filler: "x".repeat(chrome.storage.session.QUOTA_BYTES - 3000) })`);
    const list = "long.test\n" + "# what somebody wrote beside it\n".repeat(300);
    await store({ blocklistText: list });
    await synced(list);
    assert.equal(await badge(), "1");
    await use.options.run(`chrome.storage.session.remove("filler")`);
  });

  it("shows the Blocked page, whether a rule or the worker blocks", async () => {
    await block("blocked.test\nparts.test/r/all");
    for (const [url, rule] of [
      ["http://www.blocked.test/x", "blocked.test"],
      ["http://parts.test/r/all/top", "parts.test/r/all"],
      ["http://parts.test/r/%61ll", "parts.test/r/all"]
    ]) {
      await site.go(url);
      await until(site.where, (where) => where.startsWith("chrome-extension:"));
      assert.equal(await until(() => text(site, "rule").catch(() => ""), (now) => now === rule), rule, url);
    }
    await site.go("http://parts.test/other");
    assert.equal(await site.where(), "http://parts.test/other");
  });

  it("says on the Blocked page when the entry blocks no more", async () => {
    await block("blocked.test");
    await site.go("http://blocked.test/");
    await until(() => text(site, "state").catch(() => ""), (now) => now === "is on your blocklist.");
    await store({ blocklistText: "" });
    assert.equal(await until(() => text(site, "title"), (now) => now !== "Blocked"), "Not blocked");
    assert.equal(await text(site, "state"), "is no longer on your blocklist.");
  });

  // Both windows have a worker of their own, and both write the rules after every change.
  it("keeps the rules right while the list changes quickly", async () => {
    const lines = (count) => Array.from({ length: count }, (_, index) => `s${index}.test`).join("\n");
    const seen = new Set();
    for (let round = 1; round <= 40; round += 1) {
      await store({ blocklistText: lines(round % 2 ? round * 20 : 1) });
      await sleep(round * 2);
      seen.add(await badge());
    }
    assert.ok(!seen.has("!"), [...seen].join());
    await block("a.test\nb.test\nc.test");
    const rules = "chrome.declarativeNetRequest.getDynamicRules().then((all) => all.length)";
    assert.equal(await until(() => page.run(rules), (now) => now === 3), 3);
  });

  it("has a popup that puts a line back with the note behind it", async () => {
    const list = "b.test\nblocked.test # my reason\n";
    await block(list, 2);
    await site.go("http://blocked.test/");
    for (const expected of ["b.test\n", list]) {
      await site.front();
      await page.go(use.browser.address("src/popup.html"));
      assert.equal(await until(() => text(page, "subject")), "blocked.test");
      await page.run(`document.getElementById("site-action").click()`);
      assert.equal(await until(() => stored("blocklistText"), (now) => now === expected), expected);
    }
  });

  it("leaves a page alone that was open before its site was listed", async () => {
    await block("", 0);
    await site.go("http://open.test/");
    await block("open.test");
    const worker = await watch(true);
    await site.run(`history.replaceState({}, ""), 1`);
    assert.equal(await worker.settled("http://open.test/"), "http://open.test/");
    await site.send("Page.reload");
    assert.match(await until(site.where, (url) => url.startsWith("chrome-extension:")), /entry=open\.test$/);
  });

  it("has a popup that blocks the site in it and opens the list", async () => {
    await block("# mine", 0);
    await site.go("http://www.blocked.test/");
    await site.front();
    await page.go(use.browser.address("src/popup.html"));
    assert.equal(await until(() => text(page, "subject")), "blocked.test");

    await page.run(`document.getElementById("site-action").click()`);
    await synced("# mine\nblocked.test\n");
    assert.equal(await badge(), "1");
    await site.go("http://blocked.test/");
    assert.match(await site.where(), /entry=blocked\.test$/);

    const [list] = await use.browser.opened(() => page.run(`document.getElementById("open-options").click()`));
    const value = (tab) => () => tab.run(`document.getElementById("blocklist").value`).catch(() => "");
    assert.equal(await until(value(list)), "# mine\nblocked.test\n");
    assert.ok(await list.run("chrome.extension.inIncognitoContext"));
    use.private = list; // The popup has closed itself.

    // What is saved there counts in the ordinary windows too, whose page takes it over.
    await list.run(`(() => {
      document.getElementById("blocklist").value = "other.test\\nmore.test";
      document.getElementById("blocklist").dispatchEvent(new Event("input"));
      document.getElementById("save").click();
    })()`);
    await synced("other.test\nmore.test");
    assert.equal(await badge(), "2");
    assert.equal(await until(value(use.options), (now) => now.startsWith("other")), "other.test\nmore.test");
    assert.equal(await use.blockedBy("http://other.test/"), "other.test");
  });

  it("learns what changed while no private window was open", async () => {
    await block("before.test");
    const closed = use.private;
    use.private = null;
    await closed.run("chrome.windows.getCurrent().then(({ id }) => chrome.windows.remove(id))").catch(() => {});
    await until(closed.where, (where) => where === "");
    await block("after.test\nmore.test");

    [, use.private] = await openPrivate();
    await use.private.go(use.browser.address("src/options.html"));
    await synced("after.test\nmore.test");
  });
});
