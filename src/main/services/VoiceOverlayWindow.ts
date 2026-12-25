import { app, BrowserWindow, screen } from 'electron'
import { readFileSync } from 'fs'
import { join } from 'path'
import type { AppSection } from '../../shared/tray'
import type { VoiceOverlayStatePayload } from '../../shared/voiceAssistant'

const OVERLAY_WIDTH = 520
const OVERLAY_HEIGHT = 340
const OVERLAY_TOP_MARGIN = 18
const HIDE_ANIMATION_MS = 320
const OVERLAY_EVENT_PREFIX = '__zipply_overlay:'

function buildInterFontFaceCss(): string {
  const candidates = [
    { file: 'inter-cyrillic-400-normal.woff2', weight: 400, range: 'U+0301, U+0400-045F, U+0490-0491, U+04B0-04B1, U+2116' },
    { file: 'inter-latin-400-normal.woff2', weight: 400, range: 'U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+FEFF, U+FFFD' },
    { file: 'inter-cyrillic-500-normal.woff2', weight: 500, range: 'U+0301, U+0400-045F, U+0490-0491, U+04B0-04B1, U+2116' },
    { file: 'inter-latin-500-normal.woff2', weight: 500, range: 'U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+FEFF, U+FFFD' }
  ]
  const roots = [
    typeof app?.getAppPath === 'function' ? app.getAppPath() : '',
    process.cwd(),
    join(__dirname, '../..')
  ].filter(Boolean)

  const rules: string[] = []
  for (const { file, weight, range } of candidates) {
    for (const root of roots) {
      try {
        const buf = readFileSync(join(root, 'node_modules', '@fontsource', 'inter', 'files', file))
        const b64 = buf.toString('base64')
        rules.push(
          `@font-face{font-family:'Inter';font-style:normal;font-weight:${weight};font-display:swap;src:url('data:font/woff2;base64,${b64}') format('woff2');unicode-range:${range};}`
        )
        break
      } catch {
        /* try next root */
      }
    }
  }
  return rules.join('\n')
}

const OVERLAY_HTML = `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8" />
<style>
  __INTER_FONT_FACES__
  :root {
    --surface: #202020;
    --outline: #303030;
    --accent: #0088ff;
    --text: #efefef;
    --text-muted: #8e8e8e;
    --ease: cubic-bezier(0.36, 0.04, 0.25, 1);
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: transparent;
    font: 400 13.5px/19px Inter, 'Segoe UI', system-ui, sans-serif;
    user-select: none;
    -webkit-font-smoothing: antialiased;
  }
  .stage {
    width: 100%;
    height: 100%;
    display: flex;
    justify-content: center;
    align-items: flex-start;
    padding: 8px 16px 24px;
  }
  .measure {
    position: absolute;
    visibility: hidden;
    pointer-events: none;
    white-space: nowrap;
    font: 400 13.5px/19px Inter, 'Segoe UI', system-ui, sans-serif;
  }
  .pill {
    position: relative;
    width: 196px;
    padding: 11px 16px;
    border-radius: 22px;
    background: var(--surface);
    box-shadow: inset 0 0 0 1px var(--outline), 0 12px 32px rgba(0, 0, 0, 0.44);
    color: var(--text);
    overflow: hidden;
    opacity: 0;
    transform: translateY(-10px) scale(0.93);
    transform-origin: top center;
    transition:
      opacity 230ms var(--ease),
      transform 260ms var(--ease),
      width 280ms var(--ease),
      border-radius 280ms var(--ease),
      padding 280ms var(--ease),
      box-shadow 220ms var(--ease);
    will-change: transform, opacity, width;
  }
  .pill.is-visible {
    opacity: 1;
    transform: translateY(0) scale(1);
    transition:
      opacity 200ms var(--ease),
      transform 240ms var(--ease),
      width 280ms var(--ease),
      border-radius 280ms var(--ease),
      padding 280ms var(--ease),
      box-shadow 220ms var(--ease);
  }
  .pill.is-capturing {
    box-shadow: inset 0 0 0 1px rgba(0, 136, 255, 0.55), 0 12px 32px rgba(0, 0, 0, 0.44);
  }
  .pill.is-expanded {
    padding: 13px 16px 11px;
    border-radius: 16px;
  }
  .pill.is-error {
    box-shadow: inset 0 0 0 1px rgba(255, 107, 98, 0.5), 0 12px 32px rgba(0, 0, 0, 0.44);
  }

  /* Compact row (Frame 7) */
  .compact-row {
    display: flex;
    align-items: center;
    gap: 11px;
    max-height: 28px;
    opacity: 1;
    overflow: hidden;
    transition: max-height 240ms var(--ease), opacity 160ms var(--ease);
  }
  .pill.is-expanded .compact-row {
    max-height: 0;
    opacity: 0;
    pointer-events: none;
  }
  .compact-text {
    font-size: 13.5px;
    line-height: 19px;
    font-weight: 400;
    color: var(--text);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    min-width: 0;
    flex: 1;
  }

  /* Expanded query + response (Frame 8) */
  .expanded-query-wrap {
    display: grid;
    grid-template-rows: 0fr;
    opacity: 0;
    margin-bottom: 0;
    transition:
      grid-template-rows 260ms var(--ease),
      opacity 200ms var(--ease),
      margin-bottom 260ms var(--ease);
  }
  .pill.is-expanded .expanded-query-wrap {
    grid-template-rows: 1fr;
    opacity: 1;
    margin-bottom: 9px;
  }
  .expanded-query-inner { overflow: hidden; }
  .expanded-query {
    font-size: 12.5px;
    line-height: 17px;
    font-weight: 400;
    color: var(--text-muted);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .expanded-body-wrap {
    display: grid;
    grid-template-rows: 0fr;
    opacity: 0;
    transition:
      grid-template-rows 280ms var(--ease),
      opacity 220ms var(--ease) 40ms;
  }
  .pill.is-expanded .expanded-body-wrap {
    grid-template-rows: 1fr;
    opacity: 1;
  }
  .expanded-body-inner {
    overflow: hidden;
    display: flex;
    align-items: flex-start;
    gap: 11px;
  }
  .answer-scroll {
    flex: 1;
    min-width: 0;
    max-height: 172px;
    overflow-y: auto;
    scrollbar-width: none;
  }
  .answer-scroll::-webkit-scrollbar { display: none; }
  .answer-text {
    font-size: 13.5px;
    line-height: 19px;
    font-weight: 400;
    color: var(--text);
    white-space: pre-wrap;
    word-break: break-word;
  }
  .pill.is-error .answer-text {
    color: #ff8f88;
  }

  .logo {
    flex-shrink: 0;
    width: 22px;
    height: 15px;
    display: grid;
    place-items: center;
    margin-top: 2px;
    transition: transform 200ms var(--ease), opacity 200ms var(--ease);
  }
  .pill.is-capturing .logo,
  .pill.is-speaking .logo {
    animation: voiceBreath 1.5s var(--ease) infinite;
  }
  @keyframes voiceBreath {
    0%, 100% { transform: scale(1); }
    50% { transform: scale(1.06); }
  }

  .dots {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    height: 19px;
  }
  .dots span {
    width: 5px;
    height: 5px;
    border-radius: 50%;
    background: var(--accent);
    animation: dotBounce 1.1s infinite ease-in-out;
  }
  .dots span:nth-child(2) { animation-delay: 0.16s; }
  .dots span:nth-child(3) { animation-delay: 0.32s; }
  @keyframes dotBounce {
    0%, 80%, 100% { transform: translateY(0); opacity: 0.38; }
    40% { transform: translateY(-3px); opacity: 1; }
  }

  .expanded-actions-wrap {
    display: grid;
    grid-template-rows: 0fr;
    opacity: 0;
    margin-top: 0;
    transition:
      grid-template-rows 240ms var(--ease),
      opacity 180ms var(--ease) 40ms,
      margin-top 240ms var(--ease);
  }
  .pill.is-expanded .expanded-actions-wrap {
    grid-template-rows: 1fr;
    opacity: 1;
    margin-top: 7px;
  }
  .expanded-actions-inner {
    overflow: hidden;
  }
  .overlay-actions {
    display: flex;
    align-items: center;
    gap: 4px;
    padding-left: 25px;
  }
  .overlay-btn {
    padding: 3px 8px;
    border: 0;
    border-radius: 999px;
    background: transparent;
    color: var(--text-muted);
    font: 400 11.5px/15px Inter, 'Segoe UI', system-ui, sans-serif;
    cursor: pointer;
    white-space: nowrap;
    transition: background-color 140ms var(--ease), color 140ms var(--ease);
  }
  .overlay-btn.is-primary {
    color: #b8b8b8;
  }
  .overlay-btn:hover {
    background: rgb(255 255 255 / 8%);
    color: var(--text);
  }
  .overlay-btn:active {
    background: rgb(255 255 255 / 12%);
  }
  .overlay-btn:focus-visible {
    outline: 1.5px solid rgba(255, 255, 255, 0.35);
    outline-offset: 1px;
  }

  .logo {
    position: relative;
  }
  .logo.is-toolkit-running svg {
    animation: overlayZipplyWork 1.4s cubic-bezier(0.36, 0.04, 0.25, 1) infinite;
    transform-origin: center bottom;
  }
  .toolkit-chip {
    display: none;
    align-items: center;
    gap: 5px;
    flex: none;
    padding: 3px 9px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 400;
    line-height: 15px;
    white-space: nowrap;
    background: rgba(255, 255, 255, 0.06);
    color: #d4d4d4;
    transition: background-color 180ms ease, color 180ms ease;
  }
  .toolkit-chip.is-visible {
    display: inline-flex;
  }
  .toolkit-chip.is-error {
    color: #ff7b72;
  }
  .toolkit-chip svg {
    flex: none;
  }
  .expanded-toolkit-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .expanded-toolkit-row .expanded-query {
    min-width: 0;
    flex: 1 1 auto;
  }
  @keyframes overlayZipplyWork {
    0%, 100% { transform: rotate(-4deg) translateY(0); }
    50% { transform: rotate(4deg) translateY(-1px); }
  }
  @media (prefers-reduced-motion: reduce) {
    .pill,
    .compact-row,
    .expanded-query-wrap,
    .expanded-body-wrap,
    .expanded-actions-wrap,
    .overlay-btn,
    .logo,
    .toolkit-chip {
      transition: none !important;
      animation: none !important;
    }
    .logo.is-toolkit-running svg,
    .logo.is-toolkit-running::after,
    .dots span {
      animation: none !important;
    }
  }
</style>
</head>
<body>
  <div class="stage">
    <span id="measure" class="measure" aria-hidden="true"></span>
    <div id="pill" class="pill" aria-live="polite">
      <div class="compact-row">
        <div class="logo" id="logoCompact"></div>
        <div class="compact-text" id="compactText">Слушаю…</div>
        <span class="toolkit-chip" id="compactToolkit"></span>
      </div>
      <div class="expanded-query-wrap">
        <div class="expanded-query-inner">
          <div class="expanded-toolkit-row">
            <div class="expanded-query" id="expandedQuery"></div>
            <span class="toolkit-chip" id="expandedToolkit"></span>
          </div>
        </div>
      </div>
      <div class="expanded-body-wrap">
        <div class="expanded-body-inner">
          <div class="logo" id="logoExpanded"></div>
          <div class="answer-scroll" id="answerScroll">
            <div class="answer-text" id="answerText"></div>
          </div>
        </div>
      </div>
      <div class="expanded-actions-wrap">
        <div class="expanded-actions-inner">
          <div class="overlay-actions" id="overlayActions">
            <button type="button" class="overlay-btn is-primary" id="btnOpenApp">Перейти в приложение</button>
            <button type="button" class="overlay-btn" id="btnClose">Закрыть</button>
          </div>
        </div>
      </div>
    </div>
  </div>
  <script>
    const LOGO_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 402 258" width="22" height="14"><path d="M31 163C56 81 122 29 201 29S346 81 371 163" fill="none" stroke="#f5f5f5" stroke-linecap="round" stroke-width="58"/><ellipse cx="137.5" cy="220" rx="43.5" ry="37" fill="#f5f5f5"/><ellipse cx="261.5" cy="220" rx="43.5" ry="37" fill="#f5f5f5"/></svg>';
    const logoCompact = document.getElementById('logoCompact');
    const logoExpanded = document.getElementById('logoExpanded');
    logoCompact.innerHTML = LOGO_SVG;
    logoExpanded.innerHTML = LOGO_SVG;

    const TOOLKIT_ICONS = {
      web_search: '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="7" cy="7" r="4.3"/><path d="M10.2 10.2L13.6 13.6"/></svg>',
      see_screen: '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M1.8 8s2.4-4 6.2-4 6.2 4 6.2 4-2.4 4-6.2 4-6.2-4-6.2-4z"/><circle cx="8" cy="8" r="1.8"/></svg>',
      screenshot: '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 5.5V4a1.5 1.5 0 0 1 1.5-1.5h1.5m5 0H12A1.5 1.5 0 0 1 13.5 4v1.5m0 5V12a1.5 1.5 0 0 1-1.5 1.5h-1.5m-5 0H4A1.5 1.5 0 0 1 2.5 12v-1.5"/><circle cx="8" cy="8" r="2.1"/></svg>',
      terminal: '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 4.5L7 8l-3.5 3.5M8.5 11.5h4"/></svg>',
      coding_agents: '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="2.5" y="3" width="11" height="8.5" rx="2"/><path d="M6 14h4M5.8 7.2h.01M10.2 7.2h.01"/></svg>'
    };

    const pill = document.getElementById('pill');
    const measure = document.getElementById('measure');
    const compactText = document.getElementById('compactText');
    const compactToolkit = document.getElementById('compactToolkit');
    const expandedQuery = document.getElementById('expandedQuery');
    const expandedToolkit = document.getElementById('expandedToolkit');
    const answerText = document.getElementById('answerText');
    const answerScroll = document.getElementById('answerScroll');
    const btnOpenApp = document.getElementById('btnOpenApp');
    const btnClose = document.getElementById('btnClose');

    let lastInteractive = false;
    function emitOverlayEvent(payload) {
      console.debug('${OVERLAY_EVENT_PREFIX}' + JSON.stringify(payload));
    }
    function setInteractive(next) {
      const val = Boolean(next);
      if (val === lastInteractive) return;
      lastInteractive = val;
      emitOverlayEvent({ type: 'interactive', value: val });
    }

    pill.addEventListener('mouseenter', () => {
      if (pill.classList.contains('is-expanded') && pill.classList.contains('is-visible')) {
        setInteractive(true);
      }
    });
    pill.addEventListener('mouseleave', () => {
      setInteractive(false);
    });
    btnOpenApp.addEventListener('click', (e) => {
      e.stopPropagation();
      setInteractive(false);
      emitOverlayEvent({ type: 'action', action: 'open-app' });
    });
    btnClose.addEventListener('click', (e) => {
      e.stopPropagation();
      setInteractive(false);
      emitOverlayEvent({ type: 'action', action: 'close' });
    });

    function applyToolkitChip(el, toolkit) {
      if (!toolkit || !toolkit.label) {
        el.className = 'toolkit-chip';
        el.innerHTML = '';
        return;
      }
      el.className = 'toolkit-chip is-visible' +
        (toolkit.state === 'done' ? ' is-done' : toolkit.state === 'error' ? ' is-error' : '');
      const icon = TOOLKIT_ICONS[toolkit.kind] || '';
      const span = document.createElement('span');
      span.textContent = toolkit.label;
      el.innerHTML = icon;
      el.appendChild(span);
    }

    function measureCompactWidth(label, toolkitLabel) {
      measure.textContent = label || 'Слушаю…';
      let extra = 68;
      if (toolkitLabel) {
        const textW = Math.ceil(measure.getBoundingClientRect().width);
        measure.textContent = toolkitLabel;
        const chipW = Math.ceil(measure.getBoundingClientRect().width) + 38;
        return Math.max(180, Math.min(430, textW + chipW + extra));
      }
      const textW = Math.ceil(measure.getBoundingClientRect().width);
      // 32px horizontal padding + 22px logo + 11px gap = 65px
      return Math.max(156, Math.min(390, textW + extra));
    }

    window.__updateVoiceOverlay = function(state) {
      if (!state || state.phase === 'hidden') {
        setInteractive(false);
        pill.classList.remove('is-visible');
        return;
      }
      const query = (state.queryText || '').trim();
      const answer = (state.answerText || '').trim();
      const status = (state.statusText || '').trim();
      const toolkit = state.toolkit && state.toolkit.label ? state.toolkit : null;
      const toolkitRunning = Boolean(toolkit && toolkit.state === 'running');
      const expanded =
        state.phase === 'thinking' ||
        state.phase === 'speaking' ||
        state.phase === 'error' ||
        Boolean(answer);

      if (!expanded) {
        setInteractive(false);
      } else if (pill.matches(':hover')) {
        setInteractive(true);
      }

      pill.classList.toggle('is-expanded', expanded);
      pill.classList.toggle('is-capturing', state.phase === 'capturing');
      pill.classList.toggle('is-thinking', state.phase === 'thinking' || state.phase === 'transcribing');
      pill.classList.toggle('is-speaking', state.phase === 'speaking');
      pill.classList.toggle('is-error', state.phase === 'error');
      logoCompact.classList.toggle('is-toolkit-running', toolkitRunning);
      logoExpanded.classList.toggle('is-toolkit-running', toolkitRunning);
      applyToolkitChip(compactToolkit, expanded ? null : toolkit);
      applyToolkitChip(expandedToolkit, expanded ? toolkit : null);

      if (!expanded) {
        const label = query || status || 'Слушаю…';
        compactText.textContent = label;
        pill.style.width = measureCompactWidth(label, toolkit ? toolkit.label : '') + 'px';
      } else {
        pill.style.width = '440px';
        expandedQuery.textContent = query || status || 'Голосовой запрос';
        if (answer) {
          answerText.textContent = answer;
        } else {
          answerText.innerHTML = '<span class="dots"><span></span><span></span><span></span></span>';
        }
        answerScroll.scrollTop = answerScroll.scrollHeight;
      }

      requestAnimationFrame(() => {
        pill.classList.add('is-visible');
      });
    };
  </script>
</body>
</html>`

export function isMainWindowBackgrounded(mainWindow: BrowserWindow | null): boolean {
  if (!mainWindow || mainWindow.isDestroyed()) return false
  return !mainWindow.isVisible() || mainWindow.isMinimized() || !mainWindow.isFocused()
}

export function shouldShowVoiceOverlay(
  payload: VoiceOverlayStatePayload,
  backgrounded: boolean,
  dismissed = false
): boolean {
  return backgrounded && payload.phase !== 'hidden' && !dismissed
}

export function shouldExposeVoiceOverlay(
  mainWindow: BrowserWindow | null,
  mainSection: AppSection = 'voice'
): boolean {
  return isMainWindowBackgrounded(mainWindow) || mainSection !== 'voice'
}

export function shouldResetOverlayDismissal(phase: VoiceOverlayStatePayload['phase']): boolean {
  return phase === 'hidden' || phase === 'capturing' || phase === 'transcribing'
}

export type VoiceOverlayBridgeEvent =
  | { type: 'interactive'; value: boolean }
  | { type: 'action'; action: 'open-app' | 'close' }

export function parseOverlayBridgeMessage(message: string): VoiceOverlayBridgeEvent | null {
  if (!message.startsWith(OVERLAY_EVENT_PREFIX)) return null
  try {
    const parsed = JSON.parse(message.slice(OVERLAY_EVENT_PREFIX.length)) as Partial<VoiceOverlayBridgeEvent>
    if (parsed.type === 'interactive' && typeof parsed.value === 'boolean') {
      return { type: 'interactive', value: parsed.value }
    }
    if (parsed.type === 'action' && (parsed.action === 'open-app' || parsed.action === 'close')) {
      return { type: 'action', action: parsed.action }
    }
  } catch {
    return null
  }
  return null
}

export class VoiceOverlayWindow {
  private overlayWindow: BrowserWindow | null = null
  private ready = false
  private pendingState: VoiceOverlayStatePayload | null = null
  private hideTimer: ReturnType<typeof setTimeout> | undefined
  private disposed = false
  private dismissed = false
  private interactive = false
  private detachMainWindow: (() => void) | null = null

  constructor(
    private readonly getMainWindow: () => BrowserWindow | null,
    private readonly options: {
      getMainSection?: () => AppSection
      onOpenApp?: (wasBackgrounded: boolean) => void
    } = {}
  ) {}

  public attachMainWindow(mainWindow: BrowserWindow): void {
    this.detachMainWindow?.()
    const hideIfVoiceFocused = (): void => {
      const section = this.options.getMainSection?.() ?? 'voice'
      if (!isMainWindowBackgrounded(mainWindow) && section === 'voice') {
        this.dismissed = false
        this.hideImmediately()
      }
    }
    const onClosed = (): void => {
      this.dispose()
    }
    mainWindow.on('focus', hideIfVoiceFocused)
    mainWindow.on('restore', hideIfVoiceFocused)
    mainWindow.on('show', hideIfVoiceFocused)
    mainWindow.on('closed', onClosed)
    this.detachMainWindow = () => {
      mainWindow.removeListener('focus', hideIfVoiceFocused)
      mainWindow.removeListener('restore', hideIfVoiceFocused)
      mainWindow.removeListener('show', hideIfVoiceFocused)
      mainWindow.removeListener('closed', onClosed)
    }
  }

  public syncSectionVisibility(): void {
    const mainWindow = this.getMainWindow()
    const section = this.options.getMainSection?.() ?? 'voice'
    if (!isMainWindowBackgrounded(mainWindow) && section === 'voice') {
      this.dismissed = false
      this.hideImmediately()
    }
  }

  public update(payload: VoiceOverlayStatePayload): void {
    if (this.disposed) return
    if (process.env.NODE_ENV === 'test' || process.env.ZIPPLY_DISABLE_VOICE_OVERLAY === '1') {
      return
    }
    if (shouldResetOverlayDismissal(payload.phase)) {
      this.dismissed = false
    }
    const section = this.options.getMainSection?.() ?? 'voice'
    const exposed = shouldExposeVoiceOverlay(this.getMainWindow(), section)
    if (!shouldShowVoiceOverlay(payload, exposed, this.dismissed)) {
      this.hideSmoothly()
      return
    }

    if (this.hideTimer) {
      clearTimeout(this.hideTimer)
      this.hideTimer = undefined
    }

    const win = this.ensureWindow()
    this.positionWindow(win)
    if (!win.isVisible()) {
      win.showInactive()
    }
    this.pushState(payload)
  }

  public hideImmediately(): void {
    if (this.hideTimer) {
      clearTimeout(this.hideTimer)
      this.hideTimer = undefined
    }
    if (!this.overlayWindow || this.overlayWindow.isDestroyed()) return
    this.setMouseInteractive(this.overlayWindow, false)
    this.pushState({ phase: 'hidden' })
    this.overlayWindow.hide()
  }

  private hideSmoothly(): void {
    if (!this.overlayWindow || this.overlayWindow.isDestroyed() || !this.overlayWindow.isVisible()) {
      return
    }
    this.setMouseInteractive(this.overlayWindow, false)
    this.pushState({ phase: 'hidden' })
    if (this.hideTimer) clearTimeout(this.hideTimer)
    this.hideTimer = setTimeout(() => {
      this.hideTimer = undefined
      if (this.overlayWindow && !this.overlayWindow.isDestroyed()) {
        this.overlayWindow.hide()
      }
    }, HIDE_ANIMATION_MS)
  }

  private setMouseInteractive(win: BrowserWindow, next: boolean): void {
    if (this.interactive === next || win.isDestroyed()) return
    this.interactive = next
    if (next) {
      win.setIgnoreMouseEvents(false)
    } else {
      win.setIgnoreMouseEvents(true, { forward: true })
    }
  }

  private focusMainWindow(): void {
    const mainWindow = this.getMainWindow()
    if (!mainWindow || mainWindow.isDestroyed()) return
    if (mainWindow.isMinimized()) {
      mainWindow.restore()
    }
    if (!mainWindow.isVisible()) {
      mainWindow.show()
    }
    mainWindow.focus()
  }

  private handleOverlayMessage(win: BrowserWindow, message: string): void {
    const event = parseOverlayBridgeMessage(message)
    if (!event) return
    if (event.type === 'interactive') {
      this.setMouseInteractive(win, event.value)
      return
    }
    if (event.action === 'open-app') {
      const wasBackgrounded = isMainWindowBackgrounded(this.getMainWindow())
      this.dismissed = false
      this.hideImmediately()
      this.focusMainWindow()
      this.options.onOpenApp?.(wasBackgrounded)
      return
    }
    if (event.action === 'close') {
      this.dismissed = true
      this.hideSmoothly()
    }
  }

  private ensureWindow(): BrowserWindow {
    if (this.overlayWindow && !this.overlayWindow.isDestroyed()) {
      return this.overlayWindow
    }

    const win = new BrowserWindow({
      width: OVERLAY_WIDTH,
      height: OVERLAY_HEIGHT,
      show: false,
      frame: false,
      transparent: true,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      skipTaskbar: true,
      focusable: false,
      alwaysOnTop: true,
      hasShadow: false,
      autoHideMenuBar: true,
      webPreferences: {
        sandbox: true,
        contextIsolation: true
      }
    })
    win.setAlwaysOnTop(true, 'screen-saver')
    this.interactive = false
    win.setIgnoreMouseEvents(true, { forward: true })
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    win.webContents.on('will-navigate', (event, url) => {
      if (!url.startsWith('data:text/html')) event.preventDefault()
    })
    win.on('closed', () => {
      this.overlayWindow = null
      this.ready = false
      this.interactive = false
    })
    win.webContents.on('console-message', (_event, _level, message) => {
      this.handleOverlayMessage(win, message)
    })
    win.webContents.once('did-finish-load', () => {
      this.ready = true
      if (this.pendingState) {
        const state = this.pendingState
        this.pendingState = null
        this.pushState(state)
      }
    })
    const html = OVERLAY_HTML.replace('__INTER_FONT_FACES__', buildInterFontFaceCss())
    void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`).catch(error => {
      if (win.isDestroyed()) return
      console.warn('Не удалось загрузить голосовое окно.', error)
      win.destroy()
    })
    this.overlayWindow = win
    return win
  }

  private positionWindow(win: BrowserWindow): void {
    const display = screen.getPrimaryDisplay()
    const { x, y, width } = display.workArea
    const targetX = x + Math.round((width - OVERLAY_WIDTH) / 2)
    const targetY = y + OVERLAY_TOP_MARGIN
    win.setBounds({ x: targetX, y: targetY, width: OVERLAY_WIDTH, height: OVERLAY_HEIGHT })
  }

  private pushState(payload: VoiceOverlayStatePayload): void {
    if (!this.overlayWindow || this.overlayWindow.isDestroyed()) return
    if (!this.ready) {
      this.pendingState = payload
      return
    }
    const script = `window.__updateVoiceOverlay && window.__updateVoiceOverlay(${JSON.stringify(payload)});`
    void this.overlayWindow.webContents.executeJavaScript(script).catch(() => {})
  }

  public dispose(): void {
    this.disposed = true
    this.detachMainWindow?.()
    this.detachMainWindow = null
    if (this.hideTimer) {
      clearTimeout(this.hideTimer)
      this.hideTimer = undefined
    }
    if (this.overlayWindow && !this.overlayWindow.isDestroyed()) {
      this.overlayWindow.destroy()
    }
    this.overlayWindow = null
    this.ready = false
  }
}
