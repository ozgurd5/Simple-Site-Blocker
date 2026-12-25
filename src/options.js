/**
 * Simple Site Blocker — options page.
 *
 * Owns the blocklist text and nothing else. The list is validated as it is typed so the
 * consequences of a line are visible before saving, but nothing reaches storage — and so
 * nothing is blocked — until Save is pressed.
 *
 * The list of features opens as a box on the page, like the window of the other Simple
 * programs: the page stays usable behind it.
 */

import { getSettings, onSettingsChanged, setBlocklistText } from "./storage.js";
import { describeRules, parseBlocklist } from "./blocklist.js";

/** How long the transient "Saved" confirmation stays on screen. */
const SAVED_MESSAGE_MS = 4000;

/** The `keyCode` of the key with the S, which gives another letter on a Russian or a Greek keyboard. */
const S_KEY = 83;

/** So many notes are shown. With many thousands of them the page would freeze at every pause. */
const MAX_NOTES = 1000;

/** Validation runs this long after the last keystroke, not on every one. */
const VALIDATION_DELAY_MS = 150;

const ui = {
  layout: document.getElementById("layout"),
  state: document.getElementById("state"),
  blocklist: document.getElementById("blocklist"),
  save: document.getElementById("save"),
  status: document.getElementById("status"),
  notesPanel: document.getElementById("notes-panel"),
  notes: document.getElementById("notes"),
  features: document.getElementById("features"),
  featuresButton: document.getElementById("features-button")
};

/** The text as it exists in storage — the baseline "dirty" is measured against. */
let savedText = "";

/** Mirrors the global switch, which lives in the popup; shown here for context only. */
let blockingEnabled = true;

/** The stored list was changed elsewhere while there were unsaved changes here. */
let changedElsewhere = false;

/** How many times this page is writing the list right now, and whether a change was told meanwhile. */
let writing = 0;
let missedChange = false;

let savedMessageTimer = null;
let validationTimer = null;

/* -------------------------------------------------------------------------- */
/* Rendering                                                                   */
/* -------------------------------------------------------------------------- */

/** @returns {boolean} */
function isDirty() {
  return ui.blocklist.value !== savedText;
}

/**
 * The top bar reports the saved, active configuration — never the half-typed one — so it
 * always answers "what is actually being blocked right now?".
 *
 * @returns {void}
 */
function renderState() {
  const { entries } = parseBlocklist(savedText);

  ui.state.classList.toggle("state--paused", !blockingEnabled);
  ui.state.textContent = describeRules(entries.length, blockingEnabled);
}

/**
 * @param   {string} message
 * @param   {'saved'|'dirty'|'error'|null} tone
 * @returns {void}
 */
function setStatus(message, tone) {
  clearTimeout(savedMessageTimer);
  ui.status.textContent = message;
  ui.status.className = "status";
  if (tone) ui.status.classList.add(`status--${tone}`);
}

/**
 * Show whether there is something to save: on the button and in the title.
 *
 * @returns {void}
 */
function renderDirty() {
  ui.save.disabled = !isDirty();
  document.title = `${isDirty() ? "● " : ""}Blocklist - Simple Site Blocker`;
}

/** @returns {void} */
function renderDirtyStatus() {
  if (!isDirty()) {
    changedElsewhere = false;
    setStatus("", null);
  } else if (changedElsewhere) {
    setStatus("The list changed elsewhere. Saving writes your text over it.", "error");
  } else {
    setStatus("Unsaved changes", "dirty");
  }
}

/**
 * Validate what is currently in the box and show what it would mean.
 *
 * @returns {void}
 */
function validate() {
  const { warnings } = parseBlocklist(ui.blocklist.value);

  renderDirty();
  ui.notesPanel.hidden = warnings.length === 0;
  ui.layout.classList.toggle("layout--notes", warnings.length > 0);
  ui.notes.replaceChildren(...warnings.slice(0, MAX_NOTES).map(buildNote));
  if (warnings.length > MAX_NOTES) ui.notes.append(buildRest(warnings.length - MAX_NOTES));
}

/**
 * @param   {number} count Of the notes that are not shown.
 * @returns {HTMLLIElement}
 */
function buildRest(count) {
  const item = document.createElement("li");
  item.className = "note";
  item.textContent = `and ${count.toLocaleString("en")} more`;
  return item;
}

/**
 * @param   {import('./blocklist.js').Warning} warning
 * @returns {HTMLLIElement}
 */
function buildNote(warning) {
  const item = document.createElement("li");
  item.className = `note note--${warning.severity}`;

  const line = document.createElement("span");
  line.className = "note__line";
  line.textContent = `Line ${warning.line}`;

  item.append(line, warning.text);
  return item;
}

/* -------------------------------------------------------------------------- */
/* Actions                                                                     */
/* -------------------------------------------------------------------------- */

/** @returns {Promise<void>} */
async function save() {
  const text = ui.blocklist.value;
  const before = savedText;

  // Set first, so that the change is known as our own when the storage reports it.
  savedText = text;
  renderDirty();
  writing += 1;
  try {
    await setBlocklistText(text);
  } catch (error) {
    console.error("[Simple Site Blocker] Could not save the blocklist:", error);
    savedText = before;
    renderDirty();
    setStatus("Could not save. Your text is still here.", "error");
    return;
  } finally {
    writing -= 1;
    if (missedChange && writing === 0) {
      missedChange = false;
      getSettings().then(follow).catch(() => {}); // The next change is told again.
    }
  }

  changedElsewhere = false;
  renderState();
  if (isDirty()) return; // typed on meanwhile

  setStatus("Saved", "saved");
  savedMessageTimer = setTimeout(renderDirtyStatus, SAVED_MESSAGE_MS);
}

/**
 * Open the list of features, or close it when it is open. Closing gives the focus back to what
 * had it.
 *
 * @returns {void}
 */
function toggleFeatures() {
  if (ui.features.open) {
    closeFeatures();
    return;
  }

  ui.features.show();
  ui.featuresButton.setAttribute("aria-expanded", "true");
  // The keys scroll what has the focus.
  ui.features.querySelector(".box__body").focus();
}

/** @returns {void} */
function closeFeatures() {
  ui.features.close();
  ui.featuresButton.setAttribute("aria-expanded", "false");
}

/**
 * Fill the page for the first time.
 *
 * @param   {import('./storage.js').Settings} settings
 * @returns {void}
 */
function show(settings) {
  savedText = settings.blocklistText;
  blockingEnabled = settings.enabled;
  ui.blocklist.value = savedText;
  ui.blocklist.disabled = false;

  renderState();
  validate();
  renderDirtyStatus();
}

/* -------------------------------------------------------------------------- */
/* Wiring                                                                      */
/* -------------------------------------------------------------------------- */

ui.blocklist.addEventListener("input", () => {
  // The Save button and the dirty marker react immediately; parsing can wait for a pause
  // in typing, since it is the only part that touches every line.
  renderDirty();
  renderDirtyStatus();

  clearTimeout(validationTimer);
  validationTimer = setTimeout(validate, VALIDATION_DELAY_MS);
});

ui.save.addEventListener("click", save);

ui.featuresButton.addEventListener("click", toggleFeatures);
document.getElementById("features-close").addEventListener("click", closeFeatures);

// A click on a tool leaves the focus where it was, so that closing the box can give it back.
for (const tool of document.querySelectorAll(".tool")) {
  tool.addEventListener("mousedown", (event) => event.preventDefault());
}

window.addEventListener("keydown", (event) => {
  const action = actionOf(event);
  if (!action) return;

  // Without this the browser does something of its own as well: F1 opens its help.
  event.preventDefault();
  if (!event.repeat) action();
});

/**
 * @param   {KeyboardEvent} event
 * @returns {(() => void)|null} What the key does here, or null when it is none of ours.
 */
function actionOf(event) {
  // With Shift they are other keys, and some of them the browser's: Edge takes a picture of the
  // page with Ctrl+Shift+S.
  if (event.altKey || event.shiftKey) return null;

  if (event.ctrlKey || event.metaKey) {
    const isS = event.key.toLowerCase() === "s" || event.keyCode === S_KEY;
    return isS ? () => isDirty() && save() : null;
  }
  if (event.key === "F1") return toggleFeatures;
  if (event.key === "Escape" && ui.features.open) return closeFeatures;
  return null;
}

window.addEventListener("beforeunload", (event) => {
  if (!isDirty()) return;
  event.preventDefault();
  event.returnValue = "";
});

// The popup can add or remove entries while this page is open. Adopt those edits silently
// when nothing is being typed here; when there are local edits, say so rather than
// discarding either version.
onSettingsChanged(follow);

/**
 * @param   {import('./storage.js').Settings} settings As they are in the storage now.
 * @returns {void}
 */
function follow(settings) {
  // What was read before our own text is written is older than it, and not a change from elsewhere.
  if (writing > 0) {
    missedChange = true;
    return;
  }

  // It could not be read when the page opened, and now it can.
  if (ui.blocklist.disabled) {
    show(settings);
    return;
  }

  const { blocklistText } = settings;
  blockingEnabled = settings.enabled;

  const listChanged = blocklistText !== savedText;
  if (listChanged) {
    changedElsewhere = isDirty() && blocklistText !== ui.blocklist.value;
    if (!isDirty()) ui.blocklist.value = blocklistText;
    savedText = blocklistText;
  }

  renderState();
  validate();
  if (listChanged) renderDirtyStatus();
}

getSettings()
  .then((settings) => {
    show(settings);
    ui.blocklist.focus();
  })
  .catch((error) => {
    console.error("[Simple Site Blocker] Could not load the blocklist:", error);
    // There is no list to show, and none that may be written over.
    ui.blocklist.disabled = true;
    setStatus("Could not read your list.", "error");
  });
