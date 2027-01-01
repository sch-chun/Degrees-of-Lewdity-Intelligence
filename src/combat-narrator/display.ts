/**
 * Combat narration display — parallel UI block management (§3.7).
 *
 * Inserts, updates, and removes AI narration blocks in the passage DOM.
 * Each block appears at the top of the passage and shows one of
 * three states: loading, success, or error.
 *
 * All DOM classes use the `doli-cn-` prefix (DOLI CombatNarrator).
 */
import { t } from '../utils/i18n/index.js';
import './styles.css';

const BLOCK_CLASS = 'doli-cn-block';

// ── Reasoning sub-block ─────────────────────────────────────
// Mirrors the assistant panel: a collapsed <details> above the narration,
// expanded while the model is thinking and folded away once it starts writing.

const REASONING_CLASS = 'doli-cn-reasoning';
const REASONING_TITLE_CLASS = 'doli-cn-reasoning-title';
const REASONING_TEXT_CLASS = 'doli-cn-reasoning-text';

function buildReasoningBlock(): HTMLDetailsElement {
  const details = document.createElement('details');
  details.className = REASONING_CLASS;
  details.style.display = 'none';

  const summary = document.createElement('summary');
  summary.className = REASONING_TITLE_CLASS;
  summary.textContent = t('ui.reasoning');

  const pre = document.createElement('pre');
  pre.className = REASONING_TEXT_CLASS;

  details.appendChild(summary);
  details.appendChild(pre);
  return details;
}

/** Hide and clear the reasoning block (a fresh generation is starting). */
function resetReasoning(block: HTMLElement): void {
  const details = block.querySelector(`.${REASONING_CLASS}`) as HTMLDetailsElement | null;
  if (!details) return;
  details.open = false;
  details.style.display = 'none';
  const summary = details.querySelector(`.${REASONING_TITLE_CLASS}`);
  if (summary) summary.textContent = t('ui.reasoning');
  const pre = details.querySelector(`.${REASONING_TEXT_CLASS}`);
  if (pre) pre.textContent = '';
}

/**
 * Fold the reasoning block away once generation ends and label it with the
 * captured character count, matching the assistant panel's behaviour.
 */
export function renderNarrationReasoningDone(block: HTMLElement, chars: number): void {
  const details = block.querySelector(`.${REASONING_CLASS}`) as HTMLDetailsElement | null;
  if (!details || chars <= 0) return;
  const summary = details.querySelector(`.${REASONING_TITLE_CLASS}`);
  if (summary) summary.textContent = t('ui.reasoning_done', { chars });
  details.open = false;
}

/** Options for creating a narration block. */
export interface NarrationBlockOptions {
  /** Current turn number (displayed in header). */
  turnIndex: number;
  /** Callback when the user clicks regenerate. Receives the block element. */
  onRegenerate?: (block: HTMLElement) => void;
  /** Whether auto-generation is currently enabled for this combat session. */
  autoGenerateEnabled?: boolean;
  /** Callback when the user toggles the auto-generate checkbox. */
  onToggleAutoGenerate?: (enabled: boolean) => void;
  /** Header label override (defaults to the combat narration header). */
  headerLabel?: string;
}

/**
 * Insert a narration block (loading state) at the top of the current passage.
 *
 * @returns The block element, or null if the passage container isn't found.
 */
export function insertNarrationBlock(
  opts: NarrationBlockOptions,
): HTMLElement | null {
  const {
    turnIndex,
    onRegenerate,
    autoGenerateEnabled = true,
    onToggleAutoGenerate,
    headerLabel,
  } = opts;
  // SugarCube renders passage content into `#passages .passage`
  const passage = document.querySelector('#passages .passage');
  if (!passage) return null;

  const block = document.createElement('div');
  block.className = `${BLOCK_CLASS} ${BLOCK_CLASS}--loading`;
  block.dataset.turn = String(turnIndex);

  // Header: label + turn number + regenerate + collapse toggle
  const header = document.createElement('div');
  header.className = 'doli-cn-header';

  const label = document.createElement('span');
  label.className = 'doli-cn-header-label';
  label.textContent = headerLabel || t('combat.narration_header');

  const turnTag = document.createElement('span');
  turnTag.className = 'doli-cn-header-turn';
  turnTag.textContent = `T${turnIndex}`;

  // Auto-generate checkbox
  const autoLabel = document.createElement('label');
  autoLabel.className = 'doli-cn-auto-label';
  autoLabel.title = t('combat.auto_generate_title');

  const autoCheckbox = document.createElement('input');
  autoCheckbox.type = 'checkbox';
  autoCheckbox.className = 'doli-cn-auto-checkbox';
  autoCheckbox.checked = autoGenerateEnabled;
  autoCheckbox.addEventListener('change', () => {
    if (onToggleAutoGenerate) onToggleAutoGenerate(autoCheckbox.checked);
  });

  const autoText = document.createTextNode(t('combat.auto_generate'));
  autoLabel.appendChild(autoCheckbox);
  autoLabel.appendChild(autoText);

  // Regenerate button
  const regenBtn = document.createElement('button');
  regenBtn.className = 'doli-cn-regen';
  regenBtn.textContent = t('combat.regenerate');
  regenBtn.title = t('combat.regenerate_title');
  regenBtn.addEventListener('click', () => {
    if (onRegenerate) onRegenerate(block);
  });

  const toggle = document.createElement('button');
  toggle.className = 'doli-cn-toggle';
  toggle.textContent = '▼';
  toggle.title = t('combat.toggle_collapse');
  toggle.addEventListener('click', () => {
    const collapsed = block.classList.toggle(`${BLOCK_CLASS}--collapsed`);
    toggle.textContent = collapsed ? '▶' : '▼';
  });

  header.appendChild(label);
  header.appendChild(turnTag);
  header.appendChild(autoLabel);
  header.appendChild(regenBtn);
  header.appendChild(toggle);

  // Body: initially shows loading text
  const body = document.createElement('div');
  body.className = 'doli-cn-body';
  body.textContent = t('combat.generating');

  block.appendChild(header);
  block.appendChild(buildReasoningBlock());
  block.appendChild(body);
  passage.prepend(block);

  return block;
}

/**
 * Update a narration block to show the generated text (success state).
 *
 * Preserves the user's collapsed state — resetting `className` outright
 * would silently re-expand a block the user folded during streaming.
 */
export function renderNarrationSuccess(block: HTMLElement, text: string): void {
  const collapsed = block.classList.contains(`${BLOCK_CLASS}--collapsed`);
  block.className = collapsed
    ? `${BLOCK_CLASS} ${BLOCK_CLASS}--collapsed`
    : BLOCK_CLASS;
  const body = block.querySelector('.doli-cn-body');
  if (body) body.textContent = text;
}

/**
 * Incremental writer for streamed narration.
 *
 * The block keeps its `--loading` chrome until the first token arrives, then
 * flips to `--streaming`.  Writes are coalesced into one DOM update per
 * animation frame: narration arrives in hundreds of tiny deltas, and writing
 * each one synchronously thrashes layout inside the passage container.
 *
 * The final text must still be committed through `renderNarrationSuccess`,
 * which is what applies post-processing and clears the streaming state.
 */
export class NarrationStream {
  private block: HTMLElement | null;
  private body: HTMLElement | null;
  private reasoningWrap: HTMLDetailsElement | null;
  private reasoningText: HTMLElement | null;
  private rafId = 0;
  private pending = false;
  private latest = '';
  private latestReasoning = '';
  private hasReasoning = false;
  private started = false;

  constructor(block: HTMLElement) {
    this.block = block;
    this.body = block.querySelector('.doli-cn-body');
    this.reasoningWrap = block.querySelector(`.${REASONING_CLASS}`);
    this.reasoningText = block.querySelector(`.${REASONING_TEXT_CLASS}`);
  }

  /** Queue the full text accumulated so far. */
  update(text: string): void {
    this.latest = text;
    this.schedule();
  }

  /** Queue the full reasoning accumulated so far. */
  updateReasoning(text: string): void {
    this.latestReasoning = text;
    this.hasReasoning = true;

    // Reveal the block on the first delta so progress is visible.
    if (this.reasoningWrap && this.reasoningWrap.style.display === 'none') {
      this.reasoningWrap.style.display = '';
      this.reasoningWrap.open = true;
    }
    this.schedule();
  }

  private schedule(): void {
    if (!this.started) {
      this.started = true;
      if (this.block?.isConnected) {
        // Drop the italic "generating..." placeholder as soon as real
        // content exists, so the first token doesn't render as loading text.
        this.block.classList.remove(`${BLOCK_CLASS}--loading`);
        this.block.classList.add(`${BLOCK_CLASS}--streaming`);
      }
    }

    if (this.pending) return;
    this.pending = true;
    this.rafId = requestAnimationFrame(() => {
      this.pending = false;
      // SugarCube re-renders the passage container on navigation, which
      // detaches the block.  Silently stop writing instead of throwing.
      if (!this.block?.isConnected) return;
      if (this.body) this.body.textContent = this.latest;
      if (this.hasReasoning && this.reasoningText) {
        this.reasoningText.textContent = this.latestReasoning;
      }
    });
  }

  /** Cancel any queued frame (call before committing the final text). */
  cancel(): void {
    if (this.pending) {
      cancelAnimationFrame(this.rafId);
      this.pending = false;
    }
  }
}

/**
 * Update a narration block to show an error message.
 *
 * Shows the i18n-friendly message prominently; if a `detail` string
 * is provided (e.g. raw server error), it is rendered inside a
 * collapsible `<details>` so users can inspect it without clutter.
 */
export function renderNarrationError(block: HTMLElement, message: string, detail?: string): void {
  block.className = `${BLOCK_CLASS} ${BLOCK_CLASS}--error`;
  const body = block.querySelector('.doli-cn-body');
  if (!body) return;

  body.innerHTML = '';

  const msgEl = document.createElement('div');
  msgEl.className = 'doli-cn-error-message';
  msgEl.textContent = message;
  body.appendChild(msgEl);

  if (detail && detail !== message) {
    const details = document.createElement('details');
    details.className = 'doli-cn-error-details';

    const summary = document.createElement('summary');
    summary.textContent = t('llm.detail_label');
    details.appendChild(summary);

    const pre = document.createElement('pre');
    pre.className = 'doli-cn-error-detail-text';
    pre.textContent = detail;
    details.appendChild(pre);

    body.appendChild(details);
  }
}

/**
 * Reset a narration block back to loading state (used by regenerate).
 */
export function renderNarrationLoading(block: HTMLElement): void {
  block.className = `${BLOCK_CLASS} ${BLOCK_CLASS}--loading`;
  const body = block.querySelector('.doli-cn-body');
  if (body) body.textContent = t('combat.generating');
  // A regenerate starts a brand-new generation — drop the previous attempt's
  // chain of thought instead of letting it linger above the new text.
  resetReasoning(block);
}

/**
 * Show a paused state when auto-generate is disabled.
 * The header (with checkbox + regenerate) remains interactive.
 */
export function renderNarrationPaused(block: HTMLElement): void {
  block.className = `${BLOCK_CLASS} ${BLOCK_CLASS}--paused`;
  const body = block.querySelector('.doli-cn-body');
  if (body) body.textContent = t('combat.auto_paused');
}
