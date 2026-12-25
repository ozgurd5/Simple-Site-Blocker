/**
 * Tests of the options page and the popup in a real browser, with real keys and clicks.
 *
 * Run with:  node --test tests/pages.test.js
 * It needs Brave, Chrome or Edge; `SSB_BROWSER=<path>` names another one. Without any it is
 * skipped. Nothing shows on the screen and nothing goes out to the network.
 */

import assert from "node:assert/strict";
import { before, describe, it } from "node:test";

import { MAX_RULES } from "../src/blocklist.js";
import { findBrowser, until } from "./browser.js";
import { useBrowser } from "./use-browser.js";

function serve(request, response) {
  response.setHeader("content-type", "text/html");
  response.end(`<title>${request.headers.host}</title>`);
}

describe("the pages", { skip: !findBrowser() && "no browser found" }, () => {
  const use = useBrowser(serve);
  const { badge, block, blockedBy, hidden, read, store, stored, text } = use;

  describe("the options page", () => {
    const type = (value) =>
      use.options.run(`(() => {
        const box = document.getElementById("blocklist");
        box.value = ${JSON.stringify(value)};
        box.dispatchEvent(new Event("input", { bubbles: true }));
      })()`);
    const status = () => text(use.options, "status");
    const title = () => use.options.run("document.title");
    /** Whether the list of features is open, once its button shows the same. */
    const open = async () => {
      const [box, button] = await use.options.run(`[document.getElementById("features").open,
        document.getElementById("features-button").ariaExpanded === "true"]`);
      assert.equal(button, box);
      return box;
    };
    const focus = () => use.options.run("(({ id, className }) => id || className)(document.activeElement)");
    const size = (width, height) =>
      use.options.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });

    it("says what is wrong with a line and saves with Ctrl+S", async () => {
      await block("", 0);
      assert.equal(await text(use.options, "state"), "No rules yet");
      assert.ok(await hidden(use.options, "notes-panel"));

      await type("a.test\nhello world");
      assert.equal(await status(), "Unsaved changes");
      assert.equal(
        await until(() => text(use.options, "notes")),
        'Line 2"hello world" is not a site address. This line is ignored.'
      );

      assert.equal(await title(), "● Blocklist - Simple Site Blocker");
      assert.equal(await use.options.run(`document.getElementById("save").title`), "Save (Ctrl+S)");
      await use.options.press("s", { control: true });
      assert.equal(await until(status, (now) => now === "Saved"), "Saved");
      assert.equal(await title(), "Blocklist - Simple Site Blocker");
      assert.equal(await stored("blocklistText"), "a.test\nhello world");
      assert.equal(await text(use.options, "state"), "1 rule active");
      assert.ok(await use.options.run(`document.getElementById("save").disabled`));
    });

    it("saves with Ctrl+S on a keyboard with other letters too", async () => {
      for (const [index, key] of ["ы", "σ", "S"].entries()) {
        await block("", 0);
        await type(`s${index}.test`);
        await use.options.press(key, { control: true, code: 83 });
        assert.equal(await until(status, (now) => now === "Saved"), "Saved", key);
        assert.equal(await stored("blocklistText"), `s${index}.test`);
      }
      // The browsers' own, the letter that is typed with the key, and a Turkish letter that is not an S.
      await type("other.test");
      await use.options.press("Ы", { control: true, shift: true, code: 83 });
      await use.options.press("ы", { code: 83 });
      await use.options.press("ş", { control: true, code: 186 });
      assert.equal(await stored("blocklistText"), "s2.test");
      await type("s2.test");
    });

    it("greys Save with a colour of its own while there is nothing to save", async () => {
      await block("", 0);
      const look = () =>
        use.options.run(`(({ color, opacity }) => color + " " + opacity)(getComputedStyle(document.getElementById("save")))`);
      for (const [theme, off, on] of [
        ["light", "rgb(172, 178, 186) 1", "rgb(31, 35, 40) 1"],
        ["dark", "rgb(92, 97, 105) 1", "rgb(218, 221, 226) 1"]
      ]) {
        await use.options.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: theme }] });
        assert.equal(await until(look, (now) => now === off), off, theme);
        await type("a.test");
        assert.equal(await until(look, (now) => now === on), on, theme);
        await type("");
      }
      await use.options.send("Emulation.setEmulatedMedia", { features: [] });
    });

    it("takes over a change from elsewhere, unless there is something unsaved", async () => {
      await block("a.test");
      await store({ blocklistText: "a.test\nb.test" });
      const value = () => use.options.run(`document.getElementById("blocklist").value`);
      assert.equal(await until(value, (now) => now.includes("b.test")), "a.test\nb.test");

      await type("mine.test");
      await store({ enabled: false });
      assert.equal(await until(() => text(use.options, "state"), (now) => now.includes("paused")), "2 rules paused");
      assert.equal(await status(), "Unsaved changes");

      await store({ blocklistText: "theirs.test" });
      assert.match(await until(status, (now) => now.includes("elsewhere")), /changed elsewhere/);
      assert.equal(await value(), "mine.test");
      await type("theirs.test");
      assert.equal(await status(), "");
    });

    it("knows its own text when it is saved twice while the storage is slow", async () => {
      await block("", 0);
      const box = `document.getElementById("blocklist")`;
      // Reading and writing wait behind a gate each, which is shut and opened here.
      await use.options.run(`(() => {
        const { local } = chrome.storage;
        const [get, set] = [local.get.bind(local), local.set.bind(local)];
        const gates = {};
        globalThis.shut = (name) => { gates[name] = {}; gates[name].opened = new Promise((open) => { gates[name].open = open; }); };
        globalThis.open = (name) => gates[name].open();
        globalThis.reads = 0;
        local.get = async (...all) => { const read = await get(...all); reads += 1; await gates.get?.opened; return read; };
        local.set = async (...all) => { await gates.set?.opened; if (globalThis.full) throw new Error("a test"); await set(...all); };
        globalThis.said = new Set();
        const look = () => said.add(document.getElementById("status").textContent);
        new MutationObserver(look).observe(document.getElementById("status"), { childList: true });
        const { get: read, set: write } = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value");
        globalThis.type = (value) => { write.call(${box}, value); ${box}.dispatchEvent(new Event("input")); };
        globalThis.thrown = [];
        Object.defineProperty(${box}, "value", { get: read, set(value) { thrown.push(value); write.call(this, value); } });
      })()`);
      const typed = (value) => use.options.run(`type(${JSON.stringify(value)})`);
      const run = (code) => use.options.run(`${code}, 1`);
      const reads = () => use.options.run("reads");
      const save = () => use.options.press("s", { control: true });
      /** Save something, and then something else while the page still reads what the first was. */
      const saveTwice = async (first, second) => {
        const before = await reads();
        await run(`shut("get")`);
        await typed(first);
        await save();
        assert.ok(await until(reads, (now) => now > before));
        await run(`shut("set")`);
        await typed(second);
        await save();
        await run(`open("get")`);
        await read(use.options);
      };

      // The second is stored before the page has read what the first was.
      const start = await reads();
      await run(`shut("get")`);
      for (const [count, value] of ["first.test", "first.test\nsecond.test"].entries()) {
        await typed(value);
        await save();
        assert.ok(await until(reads, (now) => now > start + count));
      }
      await run(`open("get")`);
      await read(use.options);
      assert.deepEqual(await use.options.run("thrown"), []);

      // The second is still being stored.
      await saveTwice("one.test", "one.test\ntwo.test");
      await run(`open("set")`);
      assert.equal(await until(status, (now) => now === "Saved"), "Saved");
      await read(use.options);
      assert.deepEqual(await use.options.run("thrown"), []);

      await saveTwice("mine", "mine.test");
      await typed("mine.test\nmore");
      await run(`open("set")`);
      assert.equal(await until(() => stored("blocklistText"), (now) => now === "mine.test"), "mine.test");
      await read(use.options);
      assert.deepEqual(await use.options.run("[...said].filter((each) => each.includes('elsewhere'))"), []);
      assert.equal(await status(), "Unsaved changes");

      // A change from elsewhere that comes in between counts, also when the own text cannot be saved.
      await use.site.go(use.browser.address("src/popup.html"));
      const before = await reads();
      await run(`shut("set"), globalThis.full = true`);
      await save();
      await use.site.run("chrome.storage.local.set({ enabled: false })");
      assert.ok(await until(reads, (now) => now > before));
      await run(`open("set")`);
      assert.match(await until(status, (now) => now.startsWith("Could")), /^Could not save/);
      assert.equal(await until(() => text(use.options, "state"), (now) => now === "1 rule paused"), "1 rule paused");
    });

    it("says that it saved for four seconds", async () => {
      await block("", 0);
      await type("a.test");
      await use.options.run(`globalThis.shown = new Promise((done) => {
        let since;
        new MutationObserver(() => {
          const { textContent } = document.getElementById("status");
          if (textContent === "Saved") since = performance.now();
          if (textContent === "" && since) done(performance.now() - since);
        }).observe(document.getElementById("status"), { childList: true });
      }), 1`);
      await use.options.press("s", { control: true });
      const shown = await use.options.run("globalThis.shown");
      // A timer never comes early, but on a busy computer it comes late.
      assert.ok(shown > 3900 && shown < 8000, `${shown} ms`);
    });

    it("opens and closes the features with F1, and closes them with Esc", async () => {
      await block("", 0);
      await use.options.front();
      await type("unsaved.test");
      await use.options.run(`globalThis.left = [],
        addEventListener("keydown", (event) => event.defaultPrevented || left.push(event.key)), 1`);

      await use.options.press("F1");
      assert.equal(await open(), true);
      assert.equal(await focus(), "box__body");
      assert.equal(await use.options.run("getComputedStyle(document.activeElement).outlineStyle"), "none");
      const scrolled = () => use.options.run("document.activeElement.scrollTop");
      // Right after opening, a busy browser may still drop the key.
      assert.ok(await until(() => use.options.press("PageDown").then(scrolled)));
      await use.options.press("F1");
      assert.equal(await open(), false);
      assert.equal(await focus(), "blocklist");

      // A key that is held down counts once.
      await use.options.press("F1", { held: 4 });
      assert.equal(await open(), true);
      await use.options.press("Escape");
      assert.equal(await open(), false);
      assert.equal(await focus(), "blocklist");

      // Nothing else is left to the browser, whose F1 opens a page of help.
      assert.deepEqual(await use.options.run("[...new Set(left)]"), ["PageDown"]);
      assert.equal(await use.options.run(`document.getElementById("blocklist").value`), "unsaved.test");
      await type("");
    });

    it("leaves a key alone that is not in the list of keys", async () => {
      await block("", 0);
      await use.options.front();
      await type("unsaved.test");
      await use.options.run(`globalThis.left = 0, addEventListener("keydown", (event) => { left += !event.defaultPrevented; }), 1`);

      await use.options.press("F1", { shift: true });
      await use.options.press("F1", { control: true });
      await use.options.press("S", { control: true, shift: true });
      await use.options.press("Escape");
      assert.equal(await open(), false);
      assert.equal(await use.options.run("left"), 4);

      await use.options.press("F1");
      await use.options.press("F1", { shift: true });
      await use.options.press("Escape", { shift: true });
      assert.equal(await open(), true);
      assert.equal(await use.options.run("left"), 6);
      assert.equal(await stored("blocklistText"), "");
      await type("");
    });

    it("opens and closes the features with the mouse", async () => {
      await block("", 0);
      await use.options.front();
      for (const button of ["#features-button", "#features-close"]) {
        await use.options.click("#features-button");
        assert.equal(await open(), true);
        await use.options.click(button);
        assert.equal(await open(), false);
        assert.equal(await focus(), "blocklist");
      }
      assert.equal(await use.options.run(`document.getElementById("features-button").title`), "Features (F1)");
    });

    it("keeps the features on the page, however small it is", async () => {
      await use.options.front();
      // 683x300 is 1366x768 at twice the size. All but the first have a scroll bar.
      for (const [width, height] of [[1280, 800], [360, 480], [576, 400], [683, 300], [740, 400]]) {
        await size(width, height);
        const bar = await use.options.run("innerWidth - document.documentElement.clientWidth");
        assert.equal(bar > 0, width < 1280, `a scroll bar at ${width}x${height}`);
        await use.options.click("#features-button");
        const outside = await use.options.run(`(() => {
          const box = document.getElementById("features");
          const { left, top, right, bottom } = box.getBoundingClientRect();
          const body = box.querySelector(".box__body");
          body.scrollTop = body.scrollHeight;
          const last = body.lastElementChild.getBoundingClientRect();
          const { clientWidth, clientHeight, scrollWidth } = document.documentElement;
          return [left < 8, top < 40, right > clientWidth - 8, bottom > clientHeight, last.bottom > bottom,
            body.scrollWidth > body.clientWidth, scrollWidth > clientWidth].join();
        })()`);
        assert.equal(outside, Array(7).fill(false).join(), `${width}x${height}`);
        await use.options.click("#features-button");
      }
      await use.options.send("Emulation.clearDeviceMetricsOverride");
    });

    it("shows a thousand notes, and how many more there are", async () => {
      await block("", 0);
      const notes = () => use.options.run(`[...document.getElementById("notes").children].map((note) => note.textContent)`);
      const lines = (count) => Array.from({ length: count }, (_, index) => `0.0.0.0 s${index}.test`).join("\n");
      await type(lines(1000));
      assert.equal((await until(notes, (all) => all.length > 0)).length, 1000);
      assert.match((await notes()).at(-1), /^Line 1000/);
      await type(lines(3500));
      const all = await until(notes, (now) => now.length !== 1000);
      assert.equal(all.length, 1001);
      assert.match(all[999], /^Line 1000/);
      assert.equal(all[1000], "and 2,500 more");
      await type("");
    });

    it("gives the list the whole width while there is nothing to note", async () => {
      await block("a.test");
      await size(1280, 800);
      const width = () => use.options.run(`document.getElementById("blocklist").offsetWidth`);
      const whole = await width();
      await type("nonsense");
      assert.ok((await until(width, (now) => now < whole)) < whole - 300);
      await type("a.test");
      assert.equal(await until(width, (now) => now === whole), whole);
      await use.options.send("Emulation.clearDeviceMetricsOverride");
    });
  });

  describe("the popup", () => {
    let popup;

    /** Show the popup as it opens over the tab `site`. */
    async function openPopup() {
      await use.site.front();
      await popup.go(use.browser.address("src/popup.html"));
      await until(() => text(popup, "subject"));
    }

    const button = () => text(popup, "site-action");
    const click = async (id, next) => {
      const before = await button();
      await popup.run(`document.getElementById("${id}").click()`);
      assert.equal(await until(button, (now) => now !== before), next);
    };

    before(async () => {
      popup = await use.browser.open("about:blank");
    });

    it("blocks the current site and lets it go again", async () => {
      await block("# mine", 0);
      await use.site.go("http://www.blocked.test/x");
      await openPopup();
      assert.equal(await text(popup, "subject"), "blocked.test");
      assert.equal(await button(), "Block this site");

      await click("site-action", "Unblock this site");
      assert.equal(await stored("blocklistText"), "# mine\nblocked.test\n");
      await click("site-action", "Block this site");
      assert.equal(await stored("blocklistText"), "# mine\n");
    });

    it("takes a double click for one", async () => {
      await block("# mine", 0);
      await use.site.go("http://twice.test/");
      await openPopup();
      for (const [list, next] of [["# mine\ntwice.test\n", "Unblock this site"], ["# mine\n", "Block this site"]]) {
        await popup.click("#site-action", 2);
        assert.equal(await until(() => stored("blocklistText"), (now) => now === list), list);
        // A second change would be on its way by now.
        for (let round = 0; round < 3; round += 1) await read(popup);
        assert.equal(await stored("blocklistText"), list);
        assert.equal(await button(), next);
      }
    });

    it("knows a subdomain of a site on the list, and rules for parts of a site", async () => {
      await block("blocked.test\nparts.test/a\nparts.test/b");
      await store({ enabled: false });
      await until(badge, (now) => now === "off");

      await use.site.go("http://m.blocked.test/");
      await openPopup();
      assert.equal(await text(popup, "subject"), "blocked.test");
      assert.equal(await button(), "Unblock this site");
      assert.equal(await hidden(popup, "banner"), false);

      await use.site.go("http://parts.test/");
      await openPopup();
      assert.match(await text(popup, "hint"), /2 rules of their own/);

      // They are rules for a part of a subdomain too.
      await use.site.go("http://old.parts.test/");
      await openPopup();
      assert.equal(await text(popup, "subject"), "old.parts.test");
      assert.match(await text(popup, "hint"), /2 rules of their own/);
    });

    it("is switched with the space bar, not with Enter", async () => {
      await block("a.test");
      await openPopup();
      await popup.front();
      await popup.run(`document.getElementById("enabled").focus()`);
      const isOn = () => popup.run(`document.getElementById("enabled").checked`);
      await popup.press("Enter");
      assert.equal(await isOn(), true);
      await popup.press(" ");
      assert.equal(await until(badge, (now) => now === "off"), "off");
      await popup.press("Enter");
      assert.equal(await isOn(), false);
      await popup.press(" ");
      assert.equal(await until(badge, (now) => now === "1"), "1");
    });

    it("removes the rule behind the Blocked page and puts it back", async () => {
      await block("parts.test/r/all");
      await blockedBy("http://parts.test/r/all");
      await openPopup();
      assert.equal(await text(popup, "subject"), "parts.test/r/all");
      assert.equal(await text(popup, "label"), "Blocked by");
      const label = () => text(popup, "label");
      for (const now of ["On your list", "Blocked by"]) {
        await popup.click("#switch");
        assert.equal(await until(label, (said) => said === now), now);
      }
      await click("site-action", "Put it back");
      assert.equal(await text(popup, "label"), "No longer on your list");
      await click("site-action", "Remove this rule");
    });

    it("names the same rule as the Blocked page when a broader one is left", async () => {
      await block("wide.test\nwide.test/a\nother.test", 3);
      await use.site.go(use.browser.address("src/blocked.html?entry=wide.test%2Fa"));
      await openPopup();
      const both = async () => [await text(use.site, "title"), await text(use.site, "rule"), await text(popup, "label"), await text(popup, "subject")];
      const say = async (...expected) => assert.deepEqual(await until(both, (now) => now.join() === expected.join()), expected);
      await say("Blocked", "wide.test/a", "Blocked by", "wide.test/a");
      const act = () => popup.run(`document.getElementById("site-action").click()`);
      await act();
      await say("Blocked", "wide.test", "Blocked by", "wide.test");
      assert.equal(await button(), "Remove this rule");
      await act();
      await say("Not blocked", "wide.test/a", "No longer on your list", "wide.test/a");
      assert.equal(await stored("blocklistText"), "other.test");
    });

    it("puts a line back as it was, with the note behind it", async () => {
      const list = "# mine\nblocked.test # my reason\nother.test";
      // On the Blocked page, and on the site itself while blocking is off.
      for (const [enabled, off, on] of [
        [true, "Put it back", "Remove this rule"],
        [false, "Block this site", "Unblock this site"]
      ]) {
        await block(list, 2);
        await store({ enabled });
        await until(badge, (now) => now === (enabled ? "2" : "off"));
        await use.site.go("http://blocked.test/");
        await openPopup();
        await click("site-action", off);
        assert.equal(await stored("blocklistText"), "# mine\nother.test");
        // It closes when one looks at the site in between.
        await openPopup();
        await click("site-action", on);
        assert.equal(await stored("blocklistText"), list);
      }

      // Taken off by hand after that, it is a new entry.
      await store({ blocklistText: "other.test" });
      await openPopup();
      await click("site-action", "Unblock this site");
      assert.equal(await stored("blocklistText"), "other.test\nblocked.test\n");
    });

    it("adds nothing when the list is full, and says so", async () => {
      const full = Array.from({ length: MAX_RULES }, (_, index) => `s${index}.test`).join("\n");
      await block(full, MAX_RULES);
      await use.site.go("http://new.test/");
      await openPopup();
      const problem = async () => ((await hidden(popup, "problem")) ? "" : text(popup, "problem"));
      assert.equal(await problem(), "");
      for (let times = 0; times < 2; times += 1) {
        await popup.run(`document.getElementById("site-action").click()`);
        assert.equal(await until(problem), "Your list is full. The browser allows 5000 rules.");
      }
      assert.equal(await stored("blocklistText"), full);

      // One that is on the list goes and comes back, also when there are lines past the limit.
      await store({ blocklistText: `${full}\nlast.test` });
      await blockedBy("http://s7.test/");
      await openPopup();
      await click("site-action", "Put it back");
      await click("site-action", "Remove this rule");
      assert.equal(await stored("blocklistText"), `${full}\nlast.test`);
    });

    it("says what is true about an address that cannot be on the list", async () => {
      await block("a.test");
      for (const [url, name] of [
        ["http://localhost:3000/x", "localhost"],
        ["http://router/", "router"],
        ["http://[::1]/", "[::1]"]
      ]) {
        await use.site.go(url);
        await openPopup();
        assert.equal(await text(popup, "subject"), name);
        assert.equal(await text(popup, "hint"), "This address cannot be put on the list.");
        assert.ok(await hidden(popup, "site-action"), url);
      }
    });

    it("offers nothing where there is nothing to block", async () => {
      await block("a.test");
      for (const url of [
        "about:blank",
        use.browser.address("src/blocked.html?entry=x.test%0Ay.test"),
        use.browser.address("src/blocked.html?entry=nonsense")
      ]) {
        await use.site.go(url);
        await openPopup();
        assert.equal(await text(popup, "subject"), "Not a web page", url);
        assert.equal(await text(popup, "hint"), "Only web pages can be blocked.", url);
        assert.ok(await hidden(popup, "site-action"), url);
      }
    });
  });

  describe("when the settings cannot be read", () => {
    let tab;
    /** What is said once it is known. */
    const says = async (id, expected) => assert.equal(await until(() => text(tab, id), (now) => now === expected), expected);

    before(async () => {
      tab = await use.browser.open("about:blank");
      await tab.send("Page.addScriptToEvaluateOnNewDocument", {
        source: `if (globalThis.chrome?.storage) {
          const { local } = chrome.storage;
          const get = local.get.bind(local);
          local.get = (...all) => globalThis.works ? get(...all) : Promise.reject(new Error("a test"));
        }`
      });
      await block("a.test");
    });

    it("says so on the options page, and takes the list when it can be read again", async () => {
      await tab.go(use.browser.address("src/options.html"));
      await says("status", "Could not read your list.");
      assert.equal(await text(tab, "state"), "");
      const usable = () => tab.run(`!document.getElementById("blocklist").disabled`);
      assert.equal(await usable(), false);

      await tab.run("globalThis.works = true");
      await store({ enabled: false });
      assert.ok(await until(usable));
      assert.equal(await tab.run(`document.getElementById("blocklist").value`), "a.test");
      await says("state", "1 rule paused");
      await says("status", "");
    });

    it("claims nothing in the popup, and shows it all when they can be read again", async () => {
      await block("a.test");
      await use.site.go("http://b.test/");
      await use.site.front();
      const shown = () =>
        tab.run(`[...document.querySelectorAll(".switch, #banner, #label, #hint, #site-action, #problem, #count")]
          .filter((each) => each.offsetWidth > 0 && each.offsetHeight > 0)
          .map((each) => each.id || each.className).join()`);
      const header = () => tab.run(`document.querySelector(".bar").getBoundingClientRect().height`);
      const isOn = () => tab.run(`document.getElementById("enabled").checked`);
      const whole = "switch,label,site-action,count";

      await tab.go(use.browser.address("src/popup.html"));
      await says("subject", "Something went wrong");
      assert.equal(await shown(), "");
      const height = await header();
      assert.equal(height, 40);

      // It can be read again, which a change from elsewhere tells.
      await tab.run("globalThis.works = true");
      await store({ blocklistText: "a.test\nc.test" });
      await says("subject", "b.test");
      assert.equal(await shown(), whole);
      assert.equal(await text(tab, "count"), "2 rules active");
      assert.equal(await isOn(), true);
      assert.equal(await header(), height);

      // The same when it fails after something was done here; what was done counts.
      await tab.run("globalThis.works = false");
      await tab.run(`document.getElementById("enabled").click()`);
      await says("subject", "Something went wrong");
      assert.equal(await shown(), "");
      assert.equal(await stored("enabled"), false);

      await tab.run("globalThis.works = true");
      await store({ blocklistText: "a.test" });
      await says("count", "1 rule paused");
      assert.equal(await shown(), `switch,banner,${whole.slice("switch,".length)}`);
      assert.equal(await isOn(), false);
    });
  });
});
