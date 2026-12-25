/**
 * Tests of what is left when the browser is closed and started again, with the same profile and the
 * tabs that were open.
 *
 * Run with:  node --test tests/restart.test.js
 * It needs Brave, Chrome or Edge; `SSB_BROWSER=<path>` names another one. Without any it is
 * skipped. Nothing shows on the screen and nothing goes out to the network.
 */

import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { findBrowser, openBrowser, until } from "./browser.js";

/** Requests that reached the web server. */
const served = [];

/** Answers for `own.test` with a service worker that answers for its pages by itself. */
function serve(request, response) {
  served.push(request.headers.host + request.url);
  if (request.url === "/worker.js") {
    response.setHeader("content-type", "text/javascript");
    response.end(`
      addEventListener("install", () => skipWaiting());
      addEventListener("activate", (event) => event.waitUntil(clients.claim()));
      addEventListener("fetch", (event) => event.request.mode === "navigate" && event.respondWith(
        new Response("<title>its own</title>", { headers: { "content-type": "text/html" } })));`);
    return;
  }
  response.setHeader("content-type", "text/html");
  response.end(`<title>${request.headers.host}</title>`);
}

describe("a browser that is started again", { skip: !findBrowser() && "no browser found" }, () => {
  const list = "# mine\nopen.test\nown.test # why\nparts.test/a";
  const secure = ["http://own.test"];
  let browser;

  const openOptions = () => browser.open(browser.address("src/options.html"));
  const badge = (page) => () => page.run("chrome.action.getBadgeText({})");

  before(async () => {
    browser = await openBrowser(serve, secure);
    // Chrome and Edge only keep an extension that was loaded by a test once it was loaded again as
    // a person does it, with the button on its card.
    const extensions = await browser.open("chrome://extensions/");
    await extensions.run(`(async () => {
      await chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true });
      await new Promise((done) => setTimeout(done, 500));
      await chrome.developerPrivate.reload("${browser.id}", { failQuietly: false });
      await new Promise((done) => setTimeout(done, 1000));
    })()`);

    const options = await openOptions();
    await browser.open("http://open.test/");
    const own = await browser.open("http://own.test/");
    await own.run(`navigator.serviceWorker.register("/worker.js").then(() => navigator.serviceWorker.ready).then(() => 1)`);
    assert.ok(await until(() => own.run("navigator.serviceWorker.controller !== null")));
    await options.run(`chrome.storage.local.set({ blocklistText: ${JSON.stringify(list)} })`);
    assert.equal(await until(badge(options), (now) => now === "3"), "3");

    // The browser writes down which tabs are open every few seconds.
    await sleep(3000);
    await browser.close(true);
    served.length = 0;
    browser = await openBrowser(serve, secure, browser);
  });

  after(() => browser?.close());

  it("blocks the tabs that come back, without asking a site for its page", async () => {
    // The browser may leave a tab empty until somebody looks at it.
    const options = await openOptions();
    await options.run(`chrome.tabs.query({}).then(async (tabs) => {
      for (const { id, url } of tabs) {
        if (/^http:/.test(url)) await chrome.tabs.update(id, { active: true });
      }
    })`);
    const back = async () => (await browser.addresses()).flatMap((url) => new URL(url).searchParams.get("entry") ?? []).sort();
    assert.deepEqual(await until(back, (all) => all.length === 2), ["open.test", "own.test"]);
    assert.deepEqual(served.filter((request) => /^(open|own)\.test\/$/.test(request)), []);
  });

  it("has its list, its rules and its badge", async () => {
    const options = await openOptions();
    assert.equal(await until(badge(options), (now) => now === "3"), "3");
    const value = () => options.run(`document.getElementById("blocklist").value`);
    assert.equal(await until(value), list);

    const site = await browser.open("about:blank");
    await site.go("http://parts.test/a");
    assert.match(await site.where(), /entry=parts\.test%2Fa$/);
  });
});
