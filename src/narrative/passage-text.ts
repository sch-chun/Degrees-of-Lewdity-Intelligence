/**
 * Shared passage text extraction utilities.
 *
 * Used by both the combat narrator and the general scene narrator to turn the
 * rendered SugarCube passage DOM into clean narrative-only text.
 */

/** Default character limit for cleaned passage text. */
export const DEFAULT_PASSAGE_TEXT_LIMIT = 500;

/** Maximum recent pre-combat passages kept in the rolling buffer. */
export const MAX_RECENT_PASSAGE_STEPS = 10;

/** One rendered passage captured for rolling context. */
export interface PassageStep {
  /** Passage name. */
  passageName: string;
  /** Rendered narrative text stripped from DOM. */
  renderedText: string;
}

/** HTML tags whose entire subtree is removed when extracting narrative text. */
const SKIP_TAGS = new Set([
  'A', 'BUTTON', 'SELECT', 'INPUT', 'TEXTAREA', 'LABEL',
]);

/**
 * Element IDs whose entire subtree is removed when extracting narrative text.
 *
 * These cover two categories of non-narrative content rendered inside
 * `#passages .passage`:
 *
 * 1. **PassageFooter UI** — version display, export warning, settings
 *    overlay, achievement/debug panels.
 * 2. **Combat action UI** — the action-selection menu, combat settings
 *    toggle, and debug panels rendered by `<<generateActionsMan>>` /
 *    `<<printCombatMenu>>`.
 */
const SKIP_IDS = new Set([
  // PassageFooter
  'gameVersionDisplay',       // "0.5.8.9 -(ML-v2.101.1)"
  'gameVersionDisplay2',      // ".5.8.9"
  'exportWarning',            // "You haven't exported your save…"
  'customOverlayContainer',   // Settings / options overlay
  'feat',                     // Achievement display
  'debugOverlay',             // Debug overlay
  // Combat action UI
  'cbtToggleMenu',            // Combat menu toggle panel
  'listContainer',            // All body-part action lists
  'replaceAction',            // "Replace action" link container
  'combatDebug',              // Combat debug panel
]);

/**
 * Extract narrative-only text from a rendered passage DOM tree.
 *
 * Works by **cloning** the subtree and **removing** all known non-narrative
 * elements (interactive tags like `<a>/<button>`, and UI containers identified
 * by {@link SKIP_IDS}) before reading `textContent`.
 */
export function extractNarrativeText(root: DocumentFragment | Element): string {
  // Clone to avoid mutating the live DOM.
  const clone = root.cloneNode(true) as Element;

  // Remove known UI containers by ID (entire subtree removed).
  for (const id of SKIP_IDS) {
    clone.querySelector(`#${id}`)?.remove();
  }

  // Remove interactive elements by tag name.
  for (const tag of SKIP_TAGS) {
    clone.querySelectorAll(tag.toLowerCase()).forEach(el => el.remove());
  }

  return clone.textContent || '';
}

/**
 * Collapse whitespace, strip non-narrative residue, and truncate.
 *
 * Runs on the output of {@link extractNarrativeText} (which has already
 * removed interactive-element and UI-container text at the DOM level).
 */
export function trimPassageText(
  raw: string,
  maxLen: number = DEFAULT_PASSAGE_TEXT_LIMIT,
): string {
  let text = raw.replace(/\s+/g, ' ').trim();

  // Strip orphaned pipe separators (from removed link groups / section dividers).
  text = text.replace(/(\s*\|\s*)+/g, ' ').trim();

  // Strip game version patterns: "0.5.8.9", "-(ML-v2.101.1)", ".5.8.9"
  text = text.replace(/\d+\.\d+\.\d+\.\d+/g, '').trim();
  text = text.replace(/-\(ML-v[\d.]+\)/g, '').trim();

  // Strip trailing "Next".
  text = text.replace(/\s*Next\s*$/, '').trim();

  if (text.length > maxLen) {
    text = '…' + text.slice(text.length - maxLen);
  }
  return text;
}

/** Extract cleaned narrative text from the current passage DOM, if present. */
export function readCurrentPassageText(maxLen: number = DEFAULT_PASSAGE_TEXT_LIMIT): string {
  const passageEl = document.querySelector('#passages .passage');
  if (!passageEl) return '';
  return trimPassageText(extractNarrativeText(passageEl), maxLen);
}

/** Append a passage into a rolling buffer, deduplicating identical consecutive entries. */
export function pushRecentPassage(
  buffer: PassageStep[],
  step: PassageStep,
  maxSteps: number = MAX_RECENT_PASSAGE_STEPS,
): void {
  if (!step.passageName && !step.renderedText) return;
  const last = buffer[buffer.length - 1];
  if (last && last.passageName === step.passageName && last.renderedText === step.renderedText) {
    return;
  }
  buffer.push({ ...step });
  if (buffer.length > maxSteps) {
    buffer.splice(0, buffer.length - maxSteps);
  }
}