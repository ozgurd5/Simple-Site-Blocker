/**
 * Simple Site Blocker — toolbar popup.
 *
 * Three things happen here: the global switch, blocking or unblocking whatever the current
 * tab represents, and a way through to the full list. Nothing is cached between openings —
 * the popup reads storage each time it opens, so it can never show a stale list.
 *
 * Like every other surface, it writes only to storage. The service worker notices and
 * rebuilds the rules.
 */

import { getRemoved, getSettings, onSettingsChanged, rememberRemoved, setBlocklistText, setEnabled } from "./storage.js";
import {
  addEntry,
  describeRules,
  findCovering,
  findParts,
  findStanding,
  hostnameFromUrl,
  indexEntries,
  MAX_RULES,
  parseBlocklist,
  removeEntry,
  restoreEntry
} from "./blocklist.js";

const BLOCKED_PAGE_URL = chrome.runtime.getURL("src/blocked.html");

const ui = {
  switch: document.getElementById("switch"),
  enabled: document.getElementById("enabled"),
  banner: document.getElementById("banner"),
  label: document.getElementById("label"),
  subject: document.getElementById("subject"),
  hint: document.getElementById("hint"),
  action: document.getElementById("site-action"),
  problem: document.getElementById("problem"),
  count: document.getElementById("count"),
  options: document.getElementById("open-options")
};

/**
 * What the action button will act on.
 *
 * @typedef {{key: string, kind: 'domain'|'rule'}} Target
 * @type {Target|null}
 */
let target = null;

/** Whether `target` is currently on the list. */
let isListed = false;

/** The host of a web page that cannot be on the list, such as `localhost`. Then there is no target. */
let unlistable = "";

/**
 * Re-read everything and repaint. Cheap enough to run after every action, which keeps the
 * popup and storage impossible to desynchronize.
 *
 * @returns {Promise<void>}
 */
async function refresh() {
  const settings = await getSettings();
  const { entries } = parseBlocklist(settings.blocklistText);
  const index = indexEntries(entries);

  const tab = await getActiveTab();
  const url = tab?.url || tab?.pendingUrl;
  target = url ? resolveTarget(url, index) : null;
  unlistable = !target && /^https?:/.test(url) ? new URL(url).hostname : "";
  isListed = target !== null && index.has(target.key);

  render(settings, entries);
}

/**
 * Work out what the popup should offer to block or unblock.
 *
 * On the Blocked page this is the list entry that the page names, which may be a path rule: the one
 * that did the blocking, or a broader one that still does when that is gone. Anywhere else it is
 * the domain of the page being viewed, or the domain above it that is on the list.
 *
 * @param   {string} url Of the current tab.
 * @param   {Map<string, import('./blocklist.js').Entry>} index
 * @returns {Target|null}
 */
function resolveTarget(url, index) {
  if (url.startsWith(BLOCKED_PAGE_URL)) {
    // Any site can open this page with a query of its own making, and the button would write
    // it to the list. Only what is an entry as it stands gets that far.
    const rule = new URL(url).searchParams.get("entry");
    const [entry] = parseBlocklist(rule).entries;
    if (!entry || entry.key !== rule) return null;
    return { key: (findStanding(index, entry) ?? entry).key, kind: "rule" };
  }

  const domain = hostnameFromUrl(url);
  if (!domain) return null;
  return { key: findCovering(index, domain, null)?.key ?? domain, kind: "domain" };
}

/**
 * @param   {import('./storage.js').Settings} settings
 * @param   {import('./blocklist.js').Entry[]} entries
 * @returns {void}
 */
function render(settings, entries) {
  ui.switch.hidden = false;
  ui.enabled.checked = settings.enabled;
  ui.banner.hidden = settings.enabled;
  ui.count.textContent = describeRules(entries.length, settings.enabled);
  ui.action.hidden = target === null;
  ui.problem.hidden = true;

  if (!target) {
    ui.label.textContent = "Current site";
    ui.subject.textContent = unlistable || "Not a web page";
    showHint(unlistable ? "This address cannot be put on the list." : "Only web pages can be blocked.");
    return;
  }

  ui.subject.textContent = target.key;

  if (target.kind === "rule") {
    const listed = settings.enabled ? "Blocked by" : "On your list";
    ui.label.textContent = isListed ? listed : "No longer on your list";
    ui.action.textContent = isListed ? "Remove this rule" : "Put it back";
    showHint("");
  } else {
    ui.label.textContent = "Current site";
    ui.action.textContent = isListed ? "Unblock this site" : "Block this site";
    showHint(describeParts(entries));
  }
}

/**
 * @param   {string} message Empty for none.
 * @returns {void}
 */
function showHint(message) {
  ui.hint.textContent = message;
  ui.hint.hidden = message === "";
}

/**
 * Rules for a part of a site are edited on the options page, so the popup will not touch them — but it
 * says they exist, so blocking or unblocking a domain here never looks like it silently
 * ignored part of the list.
 *
 * @param   {import('./blocklist.js').Entry[]} entries
 * @returns {string} Empty when there are none.
 */
function describeParts(entries) {
  const count = findParts(entries, target.key).length;

  if (count === 0) return "";
  if (count === 1) return "A part of this site has a rule of its own. It is in the blocklist.";
  return `Parts of this site have ${count} rules of their own. They are in the blocklist.`;
}

/**
 * @returns {Promise<chrome.tabs.Tab|undefined>}
 */
async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

/**
 * Show how things are. When that cannot be read, the popup claims nothing: a switch would have to
 * stand on one side, and blocking goes on whatever it says.
 *
 * @returns {Promise<void>}
 */
async function show() {
  try {
    await refresh();
  } catch (error) {
    console.error("[Simple Site Blocker] Could not load the popup:", error);
    ui.switch.hidden = true;
    ui.banner.hidden = true;
    ui.count.textContent = "";
    ui.label.textContent = "";
    ui.subject.textContent = "Something went wrong";
    showHint("");
    ui.action.hidden = true;
    ui.problem.hidden = true;
  }
}

/**
 * Write to storage and show the result, or say that it did not work.
 *
 * @param   {() => Promise<string|void>} write May give a reason why it wrote nothing.
 * @returns {Promise<void>}
 */
async function change(write) {
  let problem;
  try {
    problem = await write();
  } catch (error) {
    console.error("[Simple Site Blocker] Could not save:", error);
    problem = "Could not save.";
  }

  await show();
  if (problem) {
    ui.problem.textContent = problem;
    ui.problem.hidden = false;
  }
}

/**
 * Take the target off the list, with what is written behind it.
 *
 * @returns {Promise<void>}
 */
async function removeTarget() {
  const { blocklistText } = await getSettings();
  const { text, removed } = removeEntry(blocklistText, target.key);

  await rememberRemoved(target.key, removed);
  await setBlocklistText(text);
}

/**
 * Put the target on the list, the way it was there before if it was.
 *
 * @returns {Promise<string|void>} Why not, when it would not count.
 */
async function addTarget() {
  const { blocklistText } = await getSettings();
  const removed = await getRemoved(target.key);
  const text = removed.length > 0 ? restoreEntry(blocklistText, removed) : addEntry(blocklistText, target.key);

  if (!indexEntries(parseBlocklist(text).entries).has(target.key)) {
    return `Your list is full. The browser allows ${MAX_RULES} rules.`;
  }
  await setBlocklistText(text);
  // Back on the list, the lines are the person's to change there.
  await rememberRemoved(target.key, []);
}

ui.enabled.addEventListener("change", () => change(() => setEnabled(ui.enabled.checked)));

ui.action.addEventListener("click", async (event) => {
  // The second click of a double click would undo the first.
  if (!target || event.detail > 1) return;

  ui.action.disabled = true;
  await change(isListed ? removeTarget : addTarget);
  ui.action.disabled = false;
});

ui.options.addEventListener("click", () => {
  chrome.runtime.openOptionsPage();
  window.close();
});

// What could not be read may be readable by now. Otherwise the popup is the one that changes things.
onSettingsChanged(() => {
  if (ui.switch.hidden) show();
});

show();
