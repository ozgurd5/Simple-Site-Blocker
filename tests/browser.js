/**
 * Starts a real browser with the extension in it, for the tests and for `pictures.js`.
 *
 * It is headless, so nothing shows on the screen, and has a profile of its own that is
 * deleted at the end, also when a test fails or the run is broken off. Every host name leads
 * to a small web server in this process: nothing goes out to the network. Which browser:
 * `SSB_BROWSER=<path>`, or the first one found.
 */

import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const EXTENSION = fileURLToPath(new URL("..", import.meta.url));

const PLACES = [
  "C:/Program Files/BraveSoftware/Brave-Browser/Application/brave.exe",
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/brave-browser",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium"
];

/** The profiles are folders with this name, the id of their process and some letters. */
const PROFILE = "simple-site-blocker-";

/** The numbers of the keys whose character does not say it. */
const KEY_CODES = { F1: 112, Escape: 27, Enter: 13, Tab: 9, PageDown: 34, " ": 32 };

/** @returns {string|undefined} */
export function findBrowser() {
  return process.env.SSB_BROWSER || PLACES.find((place) => existsSync(place));
}

/**
 * Ask again and again until the answer is the expected one, for twenty seconds at most: a
 * busy computer takes its time, and only a test that fails waits that long.
 *
 * @template T
 * @param   {() => Promise<T>} ask
 * @param   {(answer: T) => boolean} [accept]
 * @returns {Promise<T>} The last answer, expected or not.
 */
export async function until(ask, accept = Boolean) {
  const end = Date.now() + 20000;
  for (;;) {
    const answer = await ask();
    if (accept(answer) || Date.now() > end) return answer;
    await sleep(25);
  }
}

/**
 * Delete a profile. Its browser may still be ending and hold some of the files, and test files
 * that run side by side may be at the same one. What cannot be deleted goes with the next run,
 * so it is no reason to fail.
 *
 * @param   {string} profile
 * @param   {number} patience For how long to try, in milliseconds.
 * @returns {void}
 */
function removeProfile(profile, patience) {
  const end = Date.now() + patience;
  for (;;) {
    try {
      return rmSync(profile, { recursive: true, force: true });
    } catch {
      if (Date.now() > end) return;
      // Nothing asynchronous runs any more when the process ends, so it waits like this.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
}

/**
 * Delete the profiles of runs that were killed, which could not do it themselves.
 *
 * @returns {void}
 */
function removeOldProfiles() {
  for (const name of readdirSync(tmpdir())) {
    const owner = name.startsWith(PROFILE) && Number(name.slice(PROFILE.length).split("-")[0]);
    if (!owner) continue;
    try {
      process.kill(owner, 0); // only asks whether it runs
    } catch (error) {
      if (error.code === "ESRCH") removeProfile(join(tmpdir(), name), 0);
    }
  }
}

/**
 * @param   {import("node:http").RequestListener} serve Answers for every site.
 * @param   {string[]} [secure] Origins that may have a service worker although they are http.
 * @param   {{profile: string, id: string}} [earlier] What `close` left of an earlier browser: this
 *   one goes on with its profile, its open tabs and its extension.
 */
export async function openBrowser(serve, secure = [], earlier = undefined) {
  removeOldProfiles();

  const server = createServer(serve);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

  const profile = earlier?.profile ?? mkdtempSync(join(tmpdir(), `${PROFILE}${process.pid}-`));
  const browser = spawn(
    findBrowser(),
    [
      "--headless=new",
      "--remote-debugging-pipe",
      "--enable-unsafe-extension-debugging",
      `--user-data-dir=${profile}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-networking",
      "--disable-features=HttpsUpgrades,HttpsFirstBalancedMode,HttpsFirstBalancedModeAutoEnable",
      `--host-resolver-rules=MAP * 127.0.0.1:${server.address().port}`,
      `--unsafely-treat-insecure-origin-as-secure=${secure.join(",")}`,
      ...(earlier ? ["--restore-last-session"] : ["about:blank"])
    ],
    { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] }
  );

  const waiting = new Map();
  let lastId = 0;
  let received = "";

  browser.stdio[4].setEncoding("utf8").on("data", (data) => {
    const messages = (received + data).split("\0");
    received = messages.pop();
    for (const { id, error, result, method, params, sessionId } of messages.map((message) => JSON.parse(message))) {
      // A page with something unsaved asks whether to leave it, and waits until it is told.
      if (method === "Page.javascriptDialogOpening") {
        send("Page.handleJavaScriptDialog", { accept: true }, sessionId).catch(() => {});
      }
      // Nobody answers any more what was asked of a tab that is closed.
      if (method === "Target.detachedFromTarget") {
        waiting.forEach(({ of, reject }) => of === params.sessionId && reject(new Error("The tab is closed.")));
      }
      const { resolve, reject } = waiting.get(id) ?? {};
      waiting.delete(id);
      if (error) reject?.(new Error(error.message));
      else resolve?.(result);
    }
  });

  // When this process ends before `close` did its work.
  const breakOff = () => process.exit(1);
  const cleanUp = () => {
    browser.kill();
    removeProfile(profile, 5000);
  };
  process.once("exit", cleanUp);
  process.once("SIGINT", breakOff);
  process.once("SIGTERM", breakOff);

  const exited = new Promise((resolve) => browser.once("exit", resolve));
  exited.then(() => waiting.forEach(({ reject }) => reject(new Error("The browser has ended."))));

  const send = (method, params = {}, sessionId = undefined) =>
    new Promise((resolve, reject) => {
      waiting.set(++lastId, { of: sessionId, resolve, reject });
      browser.stdio[3].write(`${JSON.stringify({ id: lastId, method, params, sessionId })}\0`);
    });

  /** @param {boolean} [keep] Leave the profile for another call of `openBrowser`. */
  async function close(keep = false) {
    await send("Browser.close").catch(() => {});
    await exited;
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    if (!keep) removeProfile(profile, 5000);
    process.off("exit", cleanUp);
    process.off("SIGINT", breakOff);
    process.off("SIGTERM", breakOff);
  }

  const { id } = earlier ?? await send("Extensions.loadUnpacked", { path: EXTENSION }).catch(async (error) => {
    await close();
    throw error;
  });

  /**
   * Run code in a page or a worker.
   *
   * @param {string} expression
   * @param {string} sessionId
   */
  async function run(expression, sessionId) {
    const { result, exceptionDetails } = await send(
      "Runtime.evaluate",
      { expression, awaitPromise: true, returnByValue: true },
      sessionId
    );
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  }

  /** @param {string} targetId A page of the browser. */
  async function attach(targetId) {
    const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
    await send("Page.enable", {}, sessionId);
    const tab = {
      send: (method, params) => send(method, params, sessionId),

      /** Run code in the page. */
      run: (expression) => run(expression, sessionId),

      /** Go somewhere; what the tab shows then may be the Blocked page. */
      async go(to) {
        const { loaderId } = await tab.send("Page.navigate", { url: to });
        await until(async () => {
          const { frameTree } = await tab.send("Page.getFrameTree");
          return frameTree.frame.loaderId === loaderId || frameTree.frame.url.startsWith("chrome-extension:");
        });
        await until(() => tab.run("document.readyState === 'complete'").catch(() => false));
      },

      where: () => tab.run("location.href").catch(() => ""),

      /**
       * Press a real key.
       *
       * @param {string} key The character it gives.
       * @param {object}  [how]
       * @param {boolean} [how.control]
       * @param {boolean} [how.shift]
       * @param {number}  [how.code] Its number, where the character does not say it.
       * @param {number}  [how.held] How many times it repeats, as a key held down does.
       */
      async press(key, { control = false, shift = false, code = KEY_CODES[key], held = 0 } = {}) {
        const event = {
          key,
          modifiers: (control ? 2 : 0) + (shift ? 8 : 0),
          windowsVirtualKeyCode: code ?? key.toUpperCase().charCodeAt(0)
        };
        const character = key === "Enter" ? "\r" : key;
        const text = control || character.length > 1 ? undefined : character;
        const type = text ? "keyDown" : "rawKeyDown";

        for (let times = 0; times <= held; times += 1) {
          await tab.send("Input.dispatchKeyEvent", { ...event, type, text, autoRepeat: times > 0 });
        }
        await tab.send("Input.dispatchKeyEvent", { ...event, type: "keyUp" });
      },

      /** Click with the mouse in the middle of an element, or double-click with `times` at 2. */
      async click(selector, times = 1) {
        const [x, y] = await tab.run(`(() => {
          const element = document.querySelector(${JSON.stringify(selector)});
          const { left, top, width, height } = element.getBoundingClientRect();
          return [left + width / 2, top + height / 2];
        })()`);
        for (let clickCount = 1; clickCount <= times; clickCount += 1) {
          for (const type of ["mousePressed", "mouseReleased"]) {
            await tab.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount });
          }
          if (clickCount < times) await sleep(150);
        }
      },

      /** @returns {Promise<Buffer>} */
      async picture(options = {}) {
        const { data } = await tab.send("Page.captureScreenshot", { format: "png", ...options });
        return Buffer.from(data, "base64");
      },

      /** Bring the tab to the front of its window. */
      front: () => tab.send("Page.bringToFront")
    };

    return tab;
  }

  const workers = async () =>
    (await send("Target.getTargets")).targetInfos.filter(({ type, url }) => type === "service_worker" && url.includes(id));

  const pages = async () => {
    const { targetInfos } = await send("Target.getTargets");
    return targetInfos.filter(({ type }) => type === "page").map(({ targetId }) => targetId);
  };

  return {
    /** @param {string} file @returns {string} The address of a file of the extension. */
    address: (file) => `chrome-extension://${id}/${file}`,
    id,
    profile,

    /** The addresses in all tabs. */
    async addresses() {
      return (await send("Target.getTargets")).targetInfos.filter(({ type, url }) => type === "page" && url).map(({ url }) => url);
    },

    /** Open a tab and wait until it has loaded. */
    async open(url) {
      const { targetId } = await send("Target.createTarget", { url: "about:blank" });
      const tab = await attach(targetId);
      await tab.go(url);
      return tab;
    },

    /**
     * The tabs that something opens which is not a call of `open`.
     *
     * @param {() => Promise<unknown>} act
     * @param {number} [count] How many to wait for.
     */
    async opened(act, count = 1) {
      const before = await pages();
      await act();
      const added = async () => (await pages()).filter((page) => !before.includes(page));
      return Promise.all((await until(added, (all) => all.length >= count)).map(attach));
    },

    /**
     * The worker of the extension that runs now, or that of its private windows.
     *
     * @param {boolean} [isPrivate]
     * @returns {Promise<{run: (expression: string) => Promise<unknown>}>}
     */
    async worker(isPrivate = false) {
      for (const { targetId } of await workers()) {
        const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
        const worker = { run: (expression) => run(expression, sessionId) };
        if ((await worker.run("chrome.extension.inIncognitoContext")) === isPrivate) return worker;
        await send("Target.detachFromTarget", { sessionId });
      }
      throw new Error("The worker does not run.");
    },

    /** End the workers of the extension, as the browser does when nothing happens for a while. */
    async sleep() {
      for (const { targetId } of await workers()) await send("Target.closeTarget", { targetId });
      await until(workers, (all) => all.length === 0);
    },

    close
  };
}
