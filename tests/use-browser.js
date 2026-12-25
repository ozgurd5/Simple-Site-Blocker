/**
 * What the tests in the browser share: a browser with the extension, the options page as the
 * way to the extension's own functions, and a tab for the sites.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, beforeEach } from "node:test";

import { openBrowser, until } from "./browser.js";

/**
 * Call it inside a `describe`. The tabs are there once its tests run.
 *
 * @param {import("node:http").RequestListener} serve
 * @param {string[]} [secure]
 */
export function useBrowser(serve, secure) {
  let blocks = 0;
  const use = {
    browser: null,
    options: null,
    site: null,
    /** A page of the extension in a private window, where there is one. */
    private: null,

    store: (values) => use.options.run(`chrome.storage.local.set(${JSON.stringify(values)})`),
    stored: (key) => use.options.run(`chrome.storage.local.get("${key}").then((all) => all.${key})`),
    badge: () => use.options.run("chrome.action.getBadgeText({})"),
    text: (tab, id) => tab.run(`document.getElementById("${id}").textContent`),
    hidden: (tab, id) => tab.run(`getComputedStyle(document.getElementById("${id}")).display === "none"`),

    /**
     * Wait until every worker is done with a list. The badge does not tell: the slower of two
     * writes the number of the list before once more.
     */
    async synced(blocklistText) {
      const expected = createHash("sha256").update(blocklistText).digest("hex");
      for (const [tab, key] of [[use.options, "synced"], [use.private, "synced private"]]) {
        const last = () => tab.run(`chrome.storage.session.get("${key}").then((all) => all["${key}"])`);
        if (tab) assert.equal(await until(last, (now) => now === expected), expected, blocklistText.slice(0, 80));
      }
    },

    /**
     * Wait until the options page shows a list. It learns of it by itself, on a busy computer
     * later than the workers, and until then takes something else for unsaved.
     */
    async shown(blocklistText) {
      const value = () => use.options.run(`document.getElementById("blocklist").value`);
      assert.equal(await until(value, (now) => now === blocklistText), blocklistText);
    },

    /**
     * Store a list and wait until its rules are in force and the options page, which has nothing
     * unsaved, shows it. Before it comes one that never was, so that the workers are done with all
     * that happened until now, a visit for one, and are not taken to have synced the list because
     * they did so earlier.
     */
    async block(blocklistText, count = blocklistText.split("\n").length) {
      const before = `# ${(blocks += 1)}`;
      await use.store({ blocklistText: before, enabled: true });
      await use.synced(before);
      await use.shown(before);
      await use.store({ blocklistText });
      await use.synced(blocklistText);
      await use.shown(blocklistText);
      assert.equal(await use.badge(), count ? String(count) : "");
    },

    /**
     * Look over the shoulder of the worker, to know when it is done with a visit. It looks at every
     * one and may throw it out, but on a busy computer hears of it late, so no fixed time tells that
     * a page stays. Call it before the visit.
     *
     * @param {boolean} [isPrivate] The worker of the private windows.
     */
    async watch(isPrivate) {
      const worker = await use.browser.worker(isPrivate);
      // It comes behind the listener of the extension, so that one has begun when it is told.
      await worker.run(`globalThis.visits ??= (chrome.tabs.onUpdated.addListener((id, { status }, { url }) => {
        if (status === "loading") visits.push({ id, url });
      }), []), visits.length = 0`);

      return {
        /**
         * @param   {string} url
         * @param   {number} [times] How often it begins to load, which writing to the history does as well.
         * @returns {Promise<string>} The address of the tab, or the one it is being sent to.
         */
        async settled(url, times = 1) {
          const visits = () => worker.run(`visits.filter((visit) => visit.url === ${JSON.stringify(new URL(url).href)}).length`);
          const heard = await until(visits, (now) => now >= times);
          assert.ok(heard >= times, `the worker heard ${heard} of ${times} times of ${url}`);
          // What it asks the browser for one after the other before it throws a tab out, twice.
          return worker.run(`(async () => {
            const { id } = visits.findLast((visit) => visit.url === ${JSON.stringify(new URL(url).href)});
            let tab;
            for (let round = 0; round < 2; round += 1) {
              await chrome.storage.local.get();
              await chrome.storage.session.get();
              await chrome.action.getPopup({ tabId: id });
              tab = await chrome.tabs.get(id);
            }
            return tab.pendingUrl || tab.url;
          })()`);
        }
      };
    },

    /**
     * Wait until a page of the extension is done with a change of the storage that it was told of
     * already: it reads the storage once for each.
     */
    read: (tab) => tab.run("chrome.storage.local.get().then(() => chrome.storage.local.get()).then(() => 1)"),

    /** The entry that blocks an address, or null when the site opens and stays. */
    async blockedBy(url) {
      const entry = (address) => {
        const { protocol, searchParams } = new URL(address);
        return protocol === "chrome-extension:" ? searchParams.get("entry") : null;
      };
      const watch = await use.watch();
      await use.site.go(url);
      return entry(await use.site.where()) ?? entry(await watch.settled(url));
    },

    /** Open the two tabs, which end with the extension when it is switched off. */
    async openTabs() {
      use.options = await use.browser.open(use.browser.address("src/options.html"));
      use.site = await use.browser.open("about:blank");
    }
  };

  before(async () => {
    use.browser = await openBrowser(serve, secure);
    await use.openTabs();
  });

  after(() => use.browser?.close());

  beforeEach(() => use.options.go(use.browser.address("src/options.html")));

  return use;
}
