/**
 * Simple Site Blocker — service worker.
 *
 * Two jobs. The first is to keep the browser's dynamic declarativeNetRequest rules in
 * agreement with the stored blocklist. Once a rule is registered the browser enforces it
 * natively, which is why blocking keeps working while this worker is asleep.
 *
 * The second is to catch the visits those rules never see: a page that the site's own
 * service worker answers, and a move inside a page that is already open. See `enforce`.
 *
 * Data flows one way. Every UI surface writes to `chrome.storage.local` and nothing else;
 * the storage listener below is the single path from a change to a rule update. That
 * removes any need for message passing and any chance of two writers disagreeing.
 */

import { getSettings, onSettingsChanged } from "./storage.js";
import { blockedPagePath, buildRules, findBlocking, indexEntries, parseBlocklist } from "./blocklist.js";

/** The popup, by an address that marks a tab; see `leaveOpenPages`. */
const POPUP_OF_OPEN_PAGE = "src/popup.html#open";

/**
 * Where the session store has the fingerprint of the list that this worker synced last, or null when
 * blocking was off. Not the list itself: with a very long one the store would be full.
 * The worker of the private windows has a place of its own, as it marks the tabs there.
 */
const SYNCED = chrome.extension.inIncognitoContext ? "synced private" : "synced";

/** The same for the list that the open pages were marked for, which is known earlier in a sync. */
const MARKED = `marked for ${SYNCED}`;

const BADGE_DISABLED_TEXT = "off";
const BADGE_FAILED_TEXT = "!";
const BADGE_ACTIVE_COLOR = "#c2352f";
const BADGE_DISABLED_COLOR = "#656d76";

/**
 * Rule updates are serialized through this promise chain. Two changes arriving close
 * together — saving the options page while the popup toggles the switch — would otherwise
 * interleave their read-then-write cycles and leave stale rules behind.
 *
 * @type {Promise<void>}
 */
let pendingSync = Promise.resolve();

/** The list as it was last looked at, so that it is parsed once and not on every visit. */
let parsed = { text: "", index: new Map() };

/**
 * @param   {string} blocklistText
 * @returns {Map<string, import('./blocklist.js').Entry>}
 */
function indexList(blocklistText) {
  if (parsed.text !== blocklistText) {
    parsed = { text: blocklistText, index: indexEntries(parseBlocklist(blocklistText).entries) };
  }
  return parsed.index;
}

/**
 * @param   {string} text
 * @returns {Promise<string>}
 */
async function fingerprint(text) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Queue a rule rebuild.
 *
 * @param   {string} reason Short description, for the service worker console.
 * @returns {Promise<void>}
 */
function scheduleSync(reason) {
  pendingSync = pendingSync
    .then(() => syncRules(reason))
    .catch(async (error) => {
      console.error("[Simple Site Blocker] Rule sync failed:", error);
      await chrome.action.setBadgeText({ text: BADGE_FAILED_TEXT });
    });

  return pendingSync;
}

/**
 * Replace every dynamic rule with the set the current settings describe.
 *
 * The whole set is rewritten rather than diffed. The list is small, the API call is
 * atomic, and a full rewrite cannot drift out of sync the way an incremental update can.
 *
 * Where private windows are allowed, a second worker runs for them, and both come here after
 * every change. They share the rules and the badge, so whichever is last writes the same again.
 * The other may have added its rules since this one read `existing`: the ids about to be added
 * are therefore removed too, or the browser would refuse the update for using them twice.
 *
 * @param   {string} reason
 * @returns {Promise<void>}
 */
async function syncRules(reason) {
  const existing = await chrome.declarativeNetRequest.getDynamicRules();
  // Read last, so that a slow worker does not write an older list over that of the other.
  const { enabled, blocklistText } = await getSettings();
  const { entries } = parseBlocklist(blocklistText);
  const rules = enabled ? buildRules(entries) : [];

  const synced = enabled ? await fingerprint(blocklistText) : null;

  if (enabled) {
    await leaveOpenPages(indexList(blocklistText)).catch((error) =>
      console.error("[Simple Site Blocker] Could not mark the open pages:", error)
    );
  }
  // From here on a page that has no mark was loaded after the change, though the rules missed it.
  await chrome.storage.session.set({ [MARKED]: synced });
  await chrome.declarativeNetRequest.updateDynamicRules({
    removeRuleIds: [...existing, ...rules].map((rule) => rule.id),
    addRules: rules
  });

  await updateBadge(enabled, entries.length);
  await chrome.storage.session.set({ [SYNCED]: synced });

  console.log(`[Simple Site Blocker] ${enabled ? entries.length : 0} rule(s) active — ${reason}.`);
}

/**
 * Reflect state on the toolbar icon: the number of active rules, or `off` when blocking is
 * switched off, so a disabled extension is never mistaken for a working one.
 *
 * @param   {boolean} enabled
 * @param   {number}  count
 * @returns {Promise<void>}
 */
async function updateBadge(enabled, count) {
  await chrome.action.setBadgeBackgroundColor({
    color: enabled ? BADGE_ACTIVE_COLOR : BADGE_DISABLED_COLOR
  });

  await chrome.action.setBadgeText({
    text: enabled ? (count > 0 ? String(count) : "") : BADGE_DISABLED_TEXT
  });
}

/**
 * Mark the tabs that already show an address on the list. They are left alone until they are
 * loaded again or go somewhere, because what is typed there should not be lost.
 *
 * To the browser, a page that writes to its own history without a new address begins to load, just
 * as one that is loaded again: `tabs.onUpdated` tells the same of both, and many sites do that
 * while one reads or types. But what the toolbar icon keeps for a tab goes with the page in it,
 * and stays while the page does. So the mark is kept there, in the address of the popup, which
 * opens as always.
 *
 * @param   {Map<string, import('./blocklist.js').Entry>} index
 * @returns {Promise<void>}
 */
async function leaveOpenPages(index) {
  const tabs = (await chrome.tabs.query({})).filter(({ url }) => findBlocking(index, url));
  // A tab may be gone by now.
  await Promise.allSettled(
    tabs.map(({ id }) => chrome.action.setPopup({ tabId: id, popup: POPUP_OF_OPEN_PAGE }))
  );
}

/**
 * @param   {number} tabId
 * @param   {string} blocklistText The list that has the address in the tab.
 * @returns {Promise<boolean>} Whether the page in the tab was there before its address was listed.
 */
async function isLeftOpen(tabId, blocklistText) {
  // Right after a change the tabs have no marks yet for the new list.
  const { [MARKED]: marked } = await chrome.storage.session.get(MARKED);
  if (marked !== undefined && marked !== (await fingerprint(blocklistText))) return true;

  return (await chrome.action.getPopup({ tabId })) === chrome.runtime.getURL(POPUP_OF_OPEN_PAGE);
}

/**
 * Send a tab to the Blocked page when it shows an address on the list all the same.
 *
 * The rules only see requests that reach the network layer as a page load. A site whose own
 * service worker answers for its pages never makes one, and neither does a site that changes
 * the address without loading a page. A rule that worked leaves the tab on the Blocked page,
 * which is no web address, so nothing happens twice.
 *
 * @param   {number}  tabId
 * @param   {string}  url
 * @param   {boolean} isNew Whether the tab had another address before.
 * @returns {Promise<void>}
 */
async function enforce(tabId, url, isNew) {
  const { enabled, blocklistText } = await getSettings();
  if (!enabled) return;

  const entry = findBlocking(indexList(blocklistText), url);
  if (!entry || (!isNew && (await isLeftOpen(tabId, blocklistText)))) return;

  // The tab may have moved on, or be gone, by now.
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (tab?.url !== url) return;

  await chrome.tabs.update(tabId, { url: chrome.runtime.getURL(blockedPagePath(entry)) });
}

chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
  // A page that is loaded again brings no new address, only the news that it loads.
  const url = change.url ?? (change.status === "loading" ? tab.url : undefined);
  if (!url) return;
  enforce(tabId, url, Boolean(change.url)).catch((error) =>
    console.error("[Simple Site Blocker] Could not block a tab:", error)
  );
});

onSettingsChanged(() => scheduleSync("settings changed"));

// The rules outlive the browser session, but the badge does not, and no event tells when the
// extension is switched off and on again. The session store is emptied in all those cases, so
// an empty one means that this is the first run since. An older list than the stored one means
// that this worker missed a change, as that of the private windows does while none is open. The
// two listeners do nothing but make the browser start this worker.
chrome.runtime.onInstalled.addListener(() => {});
chrome.runtime.onStartup.addListener(() => {});

Promise.all([chrome.storage.session.get(SYNCED), getSettings()])
  .then(async ([stored, { enabled, blocklistText }]) =>
    stored[SYNCED] === (enabled ? await fingerprint(blocklistText) : null)
  )
  .catch(() => false)
  .then((isSynced) => {
    if (!isSynced) scheduleSync("worker started");
  });
