/**
 * Simple Site Blocker — the Blocked page.
 *
 * Whatever sends a visitor here puts the list entry responsible in the query string, so the
 * page can say which line did the blocking rather than just that something did. The value is
 * written with `textContent`, never as markup.
 *
 * The page stays when that entry is taken off the list or blocking is switched off, and loading it
 * again does not lead anywhere else. So it looks into the storage and says how things are now. Until
 * that is known, and when it cannot be read, the words stand that brought the visitor here.
 */

import { getSettings, onSettingsChanged } from "./storage.js";
import { findStanding, indexEntries, parseBlocklist } from "./blocklist.js";

const MAX_DISPLAY_LENGTH = 120;

const ui = {
  title: document.getElementById("title"),
  rule: document.getElementById("rule"),
  state: document.getElementById("state"),
  footnote: document.getElementById("footnote")
};

/** What the page says of an entry that blocks. */
const BLOCKED = { title: ui.title.textContent, state: ui.state.textContent, footnote: ui.footnote.textContent };

/**
 * @param   {string} rule
 * @returns {void}
 */
function showRule(rule) {
  ui.rule.textContent = rule.length > MAX_DISPLAY_LENGTH ? `${rule.slice(0, MAX_DISPLAY_LENGTH)}…` : rule;
  document.title = `${ui.rule.textContent} - Simple Site Blocker`;
}

/**
 * @param   {import('./blocklist.js').Entry} entry The one in the address.
 * @param   {import('./storage.js').Settings} settings
 * @returns {void}
 */
function show(entry, { enabled, blocklistText }) {
  const index = indexEntries(parseBlocklist(blocklistText).entries);
  const blocking = findStanding(index, entry);
  const isBlocked = blocking !== null && enabled;

  showRule((blocking ?? entry).key);
  ui.title.textContent = isBlocked ? BLOCKED.title : "Not blocked";
  ui.footnote.textContent = isBlocked ? BLOCKED.footnote : "Type its address to open it.";
  if (isBlocked) ui.state.textContent = BLOCKED.state;
  else if (blocking) ui.state.textContent = "is on your blocklist, but blocking is off.";
  else ui.state.textContent = "is no longer on your blocklist.";
}

const rule = new URLSearchParams(window.location.search).get("entry")?.trim();
if (rule) showRule(rule);

// Any site can lead here with words of its own making. Only of an entry there is something to say.
const [entry] = parseBlocklist(rule).entries;
if (entry && entry.key === rule) {
  onSettingsChanged((settings) => show(entry, settings));
  getSettings()
    .then((settings) => show(entry, settings))
    .catch((error) => console.error("[Simple Site Blocker] Could not read the blocklist:", error));
}
