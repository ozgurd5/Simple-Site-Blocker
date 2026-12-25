/**
 * Simple Site Blocker — persisted settings.
 *
 * A thin, typed wrapper over `chrome.storage`. Two keys in `local`, and only two:
 *
 *   enabled        Global on/off switch. When false, no rules are registered at all.
 *   blocklistText  The raw text exactly as the user typed it.
 *
 * The raw text is the single source of truth. Entries are derived from it on demand and
 * never stored separately, so comments, ordering and spacing survive every round trip and
 * the list can never disagree with itself.
 *
 * `local` rather than `sync`: it is the storage area Brave supports without caveats, and it
 * has no per-item size limit worth worrying about for a list of this kind.
 *
 * What the popup took off the list is remembered in `session`, which the browser holds in
 * memory and empties when it ends.
 */

/** @typedef {{enabled: boolean, blocklistText: string}} Settings */

/** @type {Readonly<Settings>} */
export const DEFAULT_SETTINGS = Object.freeze({
  enabled: true,
  blocklistText: ""
});

/** What the keys in `session` begin with that `rememberRemoved` writes. */
const REMOVED = "removed ";

/**
 * Read settings, coercing anything unexpected back to a sane value. A corrupted store
 * should degrade to "block nothing", never to a crashed service worker. When the browser cannot
 * read them at all this fails, so that nobody takes an empty list for the person's own.
 *
 * @returns {Promise<Settings>}
 */
export async function getSettings() {
  const stored = await chrome.storage.local.get(DEFAULT_SETTINGS);

  return {
    enabled: stored.enabled !== false,
    blocklistText: typeof stored.blocklistText === "string" ? stored.blocklistText : ""
  };
}

/**
 * @param   {boolean} enabled
 * @returns {Promise<void>}
 */
export async function setEnabled(enabled) {
  await chrome.storage.local.set({ enabled: Boolean(enabled) });
}

/**
 * @param   {string} blocklistText
 * @returns {Promise<void>}
 */
export async function setBlocklistText(blocklistText) {
  await chrome.storage.local.set({ blocklistText: String(blocklistText ?? "") });
}

/**
 * Remember the lines that were taken off the list for an entry, so that it can be put back as it
 * was. The popup closes as soon as one clicks elsewhere, so it cannot do that itself.
 *
 * @param   {string} key Of the entry.
 * @param   {import('./blocklist.js').RemovedLine[]} lines None to forget them.
 * @returns {Promise<void>}
 */
export async function rememberRemoved(key, lines) {
  await chrome.storage.session.set({ [REMOVED + key]: lines });
}

/**
 * @param   {string} key
 * @returns {Promise<import('./blocklist.js').RemovedLine[]>} Empty when none are remembered.
 */
export async function getRemoved(key) {
  return (await chrome.storage.session.get(REMOVED + key))[REMOVED + key] ?? [];
}

/**
 * Subscribe to changes made by any surface — the popup, the options page, or another
 * window. This is how the service worker learns that rules need rebuilding. Only the last of several
 * quick changes is reported: what was read for the ones before is out of date by then.
 *
 * @param   {(settings: Settings) => void} listener
 * @returns {void}
 */
export function onSettingsChanged(listener) {
  let last = 0;

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    if (!Object.keys(DEFAULT_SETTINGS).some((key) => key in changes)) return;

    const change = (last += 1);
    getSettings()
      .then((settings) => change === last && listener(settings))
      .catch((error) => console.error("[Simple Site Blocker] Could not follow a change:", error));
  });
}
