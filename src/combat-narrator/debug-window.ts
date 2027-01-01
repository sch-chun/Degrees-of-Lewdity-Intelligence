/**
 * Combat narration debug window.
 *
 * Mounts a small floating "Debug" button and a fixed side panel showing every
 * recorded generation attempt: the complete raw message context sent to the
 * LLM, raw output, post-processed output, reasoning, request params and errors.
 *
 * Only mounted while `combatDebugWindow` is enabled in the DOLI settings.
 */
import { t } from '../utils/i18n/index.js';
import type {
  CombatDebugRecord,
  CombatDebugStatus,
  CombatDebugStore,
  NarrativeMode,
} from './debug-log.js';
import './styles.css';

const STATUS_KEYS: Record<CombatDebugStatus, string> = {
  streaming: 'combat.debug_status_streaming',
  success: 'combat.debug_status_success',
  error: 'combat.debug_status_error',
  aborted: 'combat.debug_status_aborted',
  empty: 'combat.debug_status_empty',
  postprocess_error: 'combat.debug_status_postprocess_error',
};

function statusLabel(status: CombatDebugStatus): string {
  return t(STATUS_KEYS[status] ?? 'combat.debug_status_unknown');
}

function modeLabel(mode: NarrativeMode | string | undefined): string {
  return mode === 'scene'
    ? t('combat.debug_mode_scene')
    : t('combat.debug_mode_combat');
}

function formatTime(ts: number): string {
  try {
    return new Date(ts).toLocaleTimeString();
  } catch {
    return String(ts);
  }
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export class CombatDebugWindow {
  private readonly _store: CombatDebugStore;
  private _fab: HTMLButtonElement | null = null;
  private _panel: HTMLElement | null = null;
  private _listEl: HTMLElement | null = null;
  private _detailEl: HTMLElement | null = null;
  private _countEl: HTMLElement | null = null;
  private _mounted = false;
  private _open = false;
  private _selectedId: number | null = null;
  private _lastSeenLatestId: number | null = null;
  private _unsubscribe: (() => void) | null = null;

  private readonly _onKeydown = (e: KeyboardEvent): void => {
    if (e.key === 'Escape' && this._open) {
      this.close();
    }
  };

  constructor(store: CombatDebugStore) {
    this._store = store;
  }

  mount(): void {
    if (this._mounted) return;
    this._mounted = true;
    this._createFab();
    this._createPanel();
    this._unsubscribe = this._store.subscribe(() => this._render());
    document.addEventListener('keydown', this._onKeydown);
    this._render();
  }

  unmount(): void {
    if (!this._mounted) return;
    this._mounted = false;
    this._open = false;
    this._unsubscribe?.();
    this._unsubscribe = null;
    document.removeEventListener('keydown', this._onKeydown);
    this._fab?.remove();
    this._panel?.remove();
    this._fab = null;
    this._panel = null;
    this._listEl = null;
    this._detailEl = null;
    this._countEl = null;
  }

  toggle(): void {
    if (!this._mounted) return;
    if (this._open) this.close();
    else this.open();
  }

  open(): void {
    if (!this._mounted || !this._panel) return;
    this._open = true;
    this._panel.style.display = 'flex';
    this._panel.classList.add('doli-cndbg-panel--open');
    this._render();
  }

  close(): void {
    this._open = false;
    if (!this._panel) return;
    this._panel.style.display = 'none';
    this._panel.classList.remove('doli-cndbg-panel--open');
  }

  // ── DOM construction ─────────────────────────────────────

  private _createFab(): void {
    const fab = el('button', 'doli-cndbg-fab', t('combat.debug_button'));
    fab.type = 'button';
    fab.title = t('combat.debug_button_title');
    fab.setAttribute('aria-label', t('combat.debug_button_title'));
    fab.addEventListener('click', () => this.toggle());
    document.body.appendChild(fab);
    this._fab = fab;
  }

  private _createPanel(): void {
    const panel = el('div', 'doli-cndbg-panel');
    panel.style.display = 'none';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', t('combat.debug_title'));

    // Header
    const header = el('div', 'doli-cndbg-header');
    const titleWrap = el('div', 'doli-cndbg-header-titles');
    titleWrap.appendChild(el('div', 'doli-cndbg-title', t('combat.debug_title')));
    titleWrap.appendChild(el('div', 'doli-cndbg-subtitle', t('combat.debug_subtitle')));
    header.appendChild(titleWrap);

    const actions = el('div', 'doli-cndbg-header-actions');
    const clearBtn = el('button', 'doli-cndbg-btn', t('combat.debug_clear'));
    clearBtn.type = 'button';
    clearBtn.addEventListener('click', () => {
      this._store.clear();
      this._selectedId = null;
      this._render();
    });
    const closeBtn = el('button', 'doli-cndbg-btn', t('combat.debug_close'));
    closeBtn.type = 'button';
    closeBtn.addEventListener('click', () => this.close());
    actions.appendChild(clearBtn);
    actions.appendChild(closeBtn);
    header.appendChild(actions);
    panel.appendChild(header);

    // Body: attempt list + detail pane
    const body = el('div', 'doli-cndbg-body');

    const sidebar = el('div', 'doli-cndbg-sidebar');
    const sidebarHeader = el('div', 'doli-cndbg-sidebar-header');
    sidebarHeader.appendChild(el('span', 'doli-cndbg-sidebar-title', t('combat.debug_list_title')));
    const count = el('span', 'doli-cndbg-count', '0');
    sidebarHeader.appendChild(count);
    sidebar.appendChild(sidebarHeader);
    const list = el('div', 'doli-cndbg-list');
    sidebar.appendChild(list);
    body.appendChild(sidebar);

    const detail = el('div', 'doli-cndbg-detail');
    body.appendChild(detail);
    panel.appendChild(body);

    document.body.appendChild(panel);
    this._panel = panel;
    this._listEl = list;
    this._detailEl = detail;
    this._countEl = count;
  }

  // ── Rendering ────────────────────────────────────────────

  private _render(): void {
    if (!this._mounted) return;
    const records = this._store.records;
    const newestId = records.length ? records[records.length - 1].id : null;
    const wasFollowingLatest = this._selectedId == null || this._selectedId === this._lastSeenLatestId;

    if (newestId !== null && wasFollowingLatest) {
      this._selectedId = newestId;
    } else if (this._selectedId == null || !records.some((r) => r.id === this._selectedId)) {
      this._selectedId = newestId;
    }
    this._lastSeenLatestId = newestId;

    if (this._countEl) this._countEl.textContent = String(records.length);
    if (!this._open) return;

    this._renderList(records);
    const selected = records.find((r) => r.id === this._selectedId) ?? null;
    this._renderDetail(selected);
  }

  private _renderList(records: readonly CombatDebugRecord[]): void {
    if (!this._listEl) return;
    const list = this._listEl;
    list.innerHTML = '';

    if (records.length === 0) {
      list.appendChild(el('div', 'doli-cndbg-empty', t('combat.debug_empty')));
      return;
    }

    // Newest attempt first.
    for (let i = records.length - 1; i >= 0; i--) {
      const rec = records[i];
      const item = el('button', 'doli-cndbg-item');
      item.type = 'button';
      item.dataset.status = rec.status;
      if (rec.id === this._selectedId) item.classList.add('doli-cndbg-item--active');
      item.title = `#${rec.id} · ${rec.combatId || '(none)'}`;
      const attempt = rec.attempt > 1 ? ` · #${rec.attempt}` : '';
      item.textContent = `#${rec.id} [${modeLabel(rec.mode)}] T${rec.turnIndex}${attempt} · ${statusLabel(rec.status)} · ${formatTime(rec.startedAt)}`;
      item.addEventListener('click', () => {
        this._selectedId = rec.id;
        this._render();
      });
      list.appendChild(item);
    }
  }

  private _renderDetail(rec: CombatDebugRecord | null): void {
    const detail = this._detailEl;
    if (!detail) return;
    const previousScroll = detail.scrollTop;
    detail.innerHTML = '';

    if (!rec) {
      detail.appendChild(el('div', 'doli-cndbg-empty', t('combat.debug_empty')));
      detail.scrollTop = 0;
      return;
    }

    // ── Metadata ──
    const meta = el('div', 'doli-cndbg-meta');
    const addMeta = (labelKey: string, value: string, valueClass?: string) => {
      meta.appendChild(el('div', 'doli-cndbg-meta-label', t(labelKey)));
      const val = el('div', 'doli-cndbg-meta-value', value);
      if (valueClass) val.classList.add(valueClass);
      meta.appendChild(val);
    };

    addMeta('combat.debug_meta_status', statusLabel(rec.status), `doli-cndbg-status-${rec.status}`);
    addMeta('combat.debug_meta_mode', modeLabel(rec.mode));
    addMeta('combat.debug_meta_combat', rec.combatId || '(none)');
    const turnBits = [`T${rec.turnIndex}`, `#${rec.attempt}`];
    if (rec.isRegenerate) turnBits.push(t('combat.debug_regenerate_tag'));
    if (rec.persistenceMode && rec.persistenceMode !== 'record') turnBits.push(rec.persistenceMode);
    addMeta('combat.debug_meta_turn', turnBits.join(' · '));
    addMeta('combat.debug_meta_model', rec.model || '(unknown)');
    const timeText = rec.finishedAt != null
      ? `${formatTime(rec.startedAt)} → ${formatTime(rec.finishedAt)} (${Math.max(0, rec.finishedAt - rec.startedAt)} ms)`
      : `${formatTime(rec.startedAt)}`;
    addMeta('combat.debug_meta_time', timeText);
    addMeta('combat.debug_meta_params', this._formatParams(rec));
    detail.appendChild(meta);

    // ── Input: complete raw context ──
    const contextSection = this._section(
      t('combat.debug_section_context'),
      `${rec.messages.length}`,
    );
    if (rec.messages.length === 0) {
      contextSection.appendChild(el('div', 'doli-cndbg-empty', t('combat.debug_empty_output')));
    } else {
      rec.messages.forEach((m, idx) => {
        const msg = el('div', `doli-cndbg-msg doli-cndbg-msg--${m.role}`);
        const roleLine = t('combat.debug_message_line', {
          index: idx + 1,
          role: m.role,
          chars: m.content.length,
        });
        msg.appendChild(el('div', 'doli-cndbg-msg-role', roleLine));
        msg.appendChild(el('pre', 'doli-cndbg-pre', m.content));
        contextSection.appendChild(msg);
      });
    }
    detail.appendChild(contextSection);

    // ── Raw output ──
    const rawText = rec.rawOutput
      || (rec.status === 'streaming' ? t('combat.debug_streaming_placeholder') : t('combat.debug_empty_output'));
    detail.appendChild(this._sectionWithPre(
      t('combat.debug_section_raw_output'),
      rawText,
      rec.rawOutput.length,
    ));

    // ── Processed output ──
    if (rec.processedOutput != null) {
      detail.appendChild(this._sectionWithPre(
        t('combat.debug_section_processed_output'),
        rec.processedOutput,
        rec.processedOutput.length,
      ));
    }

    // ── Reasoning ──
    if (rec.reasoning) {
      detail.appendChild(this._sectionWithPre(
        t('combat.debug_section_reasoning'),
        rec.reasoning,
        rec.reasoning.length,
      ));
    }

    // ── Error ──
    if (rec.errorMessage || rec.errorDetail) {
      const errParts = [rec.errorMessage, rec.errorDetail].filter(Boolean) as string[];
      const section = this._sectionWithPre(
        t('combat.debug_section_error'),
        errParts.join('\n\n'),
        errParts.join('\n\n').length,
      );
      section.classList.add('doli-cndbg-section--error');
      detail.appendChild(section);
    }

    detail.scrollTop = previousScroll;
  }

  private _formatParams(rec: CombatDebugRecord): string {
    const p = rec.params;
    const bits: string[] = [];
    if (p.generationMode) bits.push(`mode=${p.generationMode}`);
    if (p.historyWindowTurns != null) bits.push(`historyWindow=${p.historyWindowTurns}`);
    if (p.temperature != null) bits.push(`temperature=${p.temperature}`);
    if (p.maxTokens != null) bits.push(`maxTokens=${p.maxTokens}`);
    if (p.thinkingEffort) bits.push(`thinking=${p.thinkingEffort}`);
    return bits.length ? bits.join(' · ') : '(default)';
  }

  private _section(title: string, count?: string): HTMLElement {
    const section = el('div', 'doli-cndbg-section');
    const header = el('div', 'doli-cndbg-section-title');
    header.appendChild(el('span', 'doli-cndbg-section-title-text', title));
    if (count !== undefined) {
      header.appendChild(el('span', 'doli-cndbg-section-count', count));
    }
    section.appendChild(header);
    return section;
  }

  private _sectionWithPre(title: string, text: string, chars: number): HTMLElement {
    const section = this._section(title, String(chars));
    section.appendChild(el('pre', 'doli-cndbg-pre', text));
    return section;
  }
}