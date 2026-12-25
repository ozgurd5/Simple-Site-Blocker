/**
 * Draws the pictures in this repository again: the icons from `assets/icon.svg`, and the
 * README's from the real pages in a real browser.
 *
 * Run with:  node tests/pictures.js            (the pictures of the README)
 *            node tests/pictures.js <folder>   (every page in both themes)
 */

import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

import { openBrowser, until } from "./browser.js";

const LIST = `# Social
instagram.com
x.com
tiktok.com

# Only the front page of everything, not all of reddit
reddit.com/r/all

# Pasted from the address bar
https://news.ycombinator.com/news?p=2

youtube,com
`;

const PAGES = [
  { name: "screenshot", file: "src/blocked.html?entry=instagram.com", width: 760, height: 440 },
  { name: "blocklist", file: "src/options.html", width: 1080, height: 720 },
  { name: "popup", file: "src/popup.html", width: 340 },
  { name: "features", file: "src/options.html", width: 1080, height: 720, open: "features" }
];

const root = fileURLToPath(new URL("..", import.meta.url));
const svg = readFileSync(join(root, "assets/icon.svg"), "base64");

const browser = await openBrowser((request, response) => {
  response.setHeader("content-type", "text/html");
  response.end(`<body style="margin:0"><img style="display:block;width:100vw" src="data:image/svg+xml;base64,${svg}">`);
});

const size = (tab, width, height) =>
  tab.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });

const site = await browser.open("http://news.example.com/");

/** One of the pages, in one theme. */
async function draw(tab, page, theme, to) {
  await tab.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: theme }] });
  await size(tab, page.width, page.height ?? 100);
  // The popup is about the tab in front, so that is the site while it loads. For the picture
  // the page itself has to be there: the browser takes seconds to draw one behind another.
  await site.front();
  await tab.go(browser.address(page.file));
  await tab.front();
  await until(() => tab.run(`document.querySelector("#state, #subject, #rule").textContent !== ""`));
  if (page.open) await tab.run(`document.getElementById("${page.open}-button").click()`);
  await tab.run("document.fonts.ready.then(() => document.activeElement.blur())");
  if (!page.height) await size(tab, page.width, await tab.run("Math.ceil(document.body.getBoundingClientRect().height)"));

  // Of a box only the box itself.
  const clip = page.open && await tab.run(`(() => {
    const { x, y, width, height } = document.getElementById("${page.open}").getBoundingClientRect();
    return { x, y, width, height, scale: 1 };
  })()`);
  writeFileSync(to, await tab.picture(clip ? { clip } : {}));
}

try {
  const page = await browser.open(browser.address("src/options.html"));
  const store = (values) => page.run(`chrome.storage.local.set(${JSON.stringify(values)})`);
  const folder = process.argv[2];

  await store({ blocklistText: LIST, enabled: true });

  if (folder) {
    for (const theme of ["light", "dark"]) {
      for (const each of PAGES) await draw(page, each, theme, join(folder, `${each.name}-${theme}.png`));
    }
  } else {
    for (const each of PAGES) await draw(page, each, "light", join(root, `docs/${each.name}.png`));

    await site.front();
    await site.send("Emulation.setDefaultBackgroundColorOverride", { color: { r: 0, g: 0, b: 0, a: 0 } });
    for (const pixels of [16, 32, 48, 128]) {
      await size(site, pixels, pixels);
      writeFileSync(join(root, `assets/icon${pixels}.png`), await site.picture());
    }
  }
} finally {
  await browser.close();
}
