import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { open } from '@tauri-apps/plugin-dialog'

import {
  CONTROL_GROUPS,
  PERFORMANCE_PRESETS,
  SETTING_CATALOG,
  SETTING_SECTIONS,
  formatChoiceLabel,
  type SettingTabTarget,
} from './catalog'
import './style.css'
import type {
  AutoCenterMode,
  Bindings,
  BindingsPayload,
  Bootstrap,
  Config,
  Definition,
  Hardware,
  LogFilter,
  Package,
  PathCheckState,
  Paths,
  ProcessKind,
  ProcessStatus,
  PromptStyle,
  RuntimeProgress,
  SprintMode,
  StoredLogLine,
  TabId,
  Values,
} from './types'

const TABS: { id: TabId; label: string }[] = [
  { id: 'home', label: 'Inicio' },
  { id: 'video', label: 'Video e Tela' },
  { id: 'graphics', label: 'Graficos e Mundo' },
  { id: 'performance', label: 'Desempenho' },
  { id: 'controls', label: 'Controles' },
  { id: 'runtimes', label: 'Runtimes' },
  { id: 'console', label: 'Console' },
]

interface InspectorItem {
  id: string
  index: number
  total: number
  title: string
  description: string
  meta?: { label: string; value: string }[]
  resetSettingKey?: string
  resetLaunchField?: string
  isChanged?: boolean
}

let boot: Bootstrap | null = null
let config: Config | null = null
let hardware: Hardware | null = null
let settingsValues: Values = {}
let bindingsPayload: BindingsPayload | null = null
let packages: Package[] = []
let pathStates: Partial<Record<keyof Paths, PathCheckState>> = {}
let activeTab: TabId = 'home'
let graphicsSectionFilter = 'Todas'
let settingSearch = ''
let logFilter: LogFilter = 'all'
let logs: StoredLogLine[] = []
let processStatus: ProcessStatus | null = null
let runtimeProgress: RuntimeProgress | null = null
let installingRuntime = false
let captureAction: string | null = null
let focusedId: string | null = null
let inspectorItems: InspectorItem[] = []
let inspectorById = new Map<string, InspectorItem>()
const tabScrollTop: Partial<Record<TabId, number>> = {}
let toast: { text: string; error: boolean } | null = null
let toastTimer: number | null = null
let configQueue: Promise<void> = Promise.resolve()
let settingsQueue: Promise<void> = Promise.resolve()
let pendingSettings: Values = {}
let settingsFlushTimer: number | null = null
let bindingsTimer: number | null = null

const appRoot = document.getElementById('app')!

function esc(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function showToast(text: string, error = false): void {
  toast = { text, error }
  if (toastTimer !== null) window.clearTimeout(toastTimer)
  toastTimer = window.setTimeout(() => {
    toast = null
    renderToast()
  }, 4000)
  renderToast()
}

function renderToast(): void {
  const existing = document.getElementById('toast-root')
  if (!toast) {
    existing?.remove()
    return
  }
  const node = existing ?? document.createElement('div')
  node.id = 'toast-root'
  node.className = `toast${toast.error ? ' error' : ''}`
  node.textContent = toast.text
  if (!existing) document.body.appendChild(node)
}

function pushLog(source: string, text: string): void {
  const now = new Date()
  const timestamp = now.toTimeString().slice(0, 8)
  const category =
    text.toLowerCase().includes('shader') || text.toLowerCase().includes('pipeline')
      ? 'shaders'
      : 'game'
  logs.push({ source, text, category, timestamp })
  if (logs.length > 1500) {
    logs = logs.slice(logs.length - 1500)
  }
  if (activeTab === 'console') render()
}

function enqueueConfigSave(label: string): void {
  if (!config) return
  const snapshot: Config = JSON.parse(JSON.stringify(config)) as Config
  configQueue = configQueue.then(async () => {
    try {
      await invoke<void>('save_config', { config: snapshot })
    } catch (error) {
      showToast(`Erro ao salvar ${label}: ${String(error)}`, true)
    }
  })
}

function queueSettingWrite(key: string, value: string): void {
  if (value === 'default') {
    delete settingsValues[key]
  } else {
    settingsValues[key] = value
  }
  pendingSettings[key] = value
  if (settingsFlushTimer !== null) window.clearTimeout(settingsFlushTimer)
  settingsFlushTimer = window.setTimeout(() => {
    void flushPendingSettings()
  }, 250)
}

async function flushPendingSettings(): Promise<void> {
  if (!config) return
  const batch = pendingSettings
  pendingSettings = {}
  settingsFlushTimer = null
  if (Object.keys(batch).length === 0) return
  const dataDir = config.paths.dataDir
  settingsQueue = settingsQueue.then(async () => {
    try {
      const updated = await invoke<Values>('save_settings', { dataDir, changes: batch })
      settingsValues = updated
      if (activeTab === 'video' || activeTab === 'graphics' || activeTab === 'performance') {
        render()
      }
    } catch (error) {
      showToast(`Erro ao gravar settings.ini: ${String(error)}`, true)
    }
  })
  await settingsQueue
}

function scheduleBindingsSave(): void {
  if (!bindingsPayload || !config) return
  if (bindingsTimer !== null) window.clearTimeout(bindingsTimer)
  bindingsTimer = window.setTimeout(async () => {
    bindingsTimer = null
    if (!bindingsPayload || !config) return
    try {
      const updated = await invoke<BindingsPayload>('save_bindings', {
        bindingsPath: config.paths.bindings,
        gameDir: config.paths.gameDir,
        bindings: bindingsPayload.bindings,
      })
      bindingsPayload = updated
    } catch (error) {
      showToast(`Erro ao salvar controles: ${String(error)}`, true)
    }
  }, 150)
}

async function refreshPathsValidation(): Promise<void> {
  if (!config) return
  const keys: (keyof Paths)[] = [
    'gameDir',
    'larpExe',
    'dataDir',
    'cacheDir',
    'bindings',
    'shaderReplace',
  ]
  const optionalKeys = new Set<keyof Paths>(['bindings', 'shaderReplace'])
  const next: Partial<Record<keyof Paths, PathCheckState>> = {}
  await Promise.all(
    keys.map(async (key) => {
      const value = config!.paths[key]
      if (!value && optionalKeys.has(key)) {
        next[key] = { state: 'optional', detail: 'Opcional / automatico' }
        return
      }
      if (!value) {
        next[key] = { state: 'missing', detail: 'Caminho nao selecionado' }
        return
      }
      try {
        await invoke<void>('check_path', { key, path: value })
        next[key] = { state: 'ok', detail: 'Validado' }
      } catch (error) {
        next[key] = { state: 'error', detail: String(error) }
      }
    }),
  )
  pathStates = next
}

async function refreshSettings(): Promise<void> {
  if (!config?.paths.dataDir) return
  try {
    settingsValues = await invoke<Values>('load_settings', { dataDir: config.paths.dataDir })
  } catch {
    settingsValues = {}
  }
}

async function refreshBindings(): Promise<void> {
  if (!config) return
  try {
    bindingsPayload = await invoke<BindingsPayload>('load_bindings', {
      bindingsPath: config.paths.bindings,
      gameDir: config.paths.gameDir,
    })
  } catch (error) {
    showToast(`Erro ao carregar controles: ${String(error)}`, true)
  }
}

async function refreshRuntimes(): Promise<void> {
  if (!config) return
  try {
    packages = await invoke<Package[]>('runtime_status', { larpExe: config.paths.larpExe })
  } catch (error) {
    showToast(`Erro ao verificar runtimes: ${String(error)}`, true)
  }
}

function settingCurrentValue(def: Definition): string {
  if (def.key === 'resolution') {
    return config?.launch.resolution ?? 'default'
  }
  return settingsValues[def.key] ?? 'default'
}

function getDefinitionsForTab(tab: SettingTabTarget): { section: string; items: Definition[] }[] {
  if (!boot) return []
  const order = SETTING_SECTIONS[tab]
  const bySection = new Map<string, Definition[]>()
  for (const s of order) bySection.set(s, [])

  const query = settingSearch.trim().toLowerCase()

  for (const def of boot.definitions) {
    const meta = SETTING_CATALOG[def.key]
    const targetTab: SettingTabTarget = meta?.tab ?? 'graphics'
    if (targetTab !== tab) continue
    const section = meta?.section ?? 'Avancado'
    if (tab === 'graphics' && graphicsSectionFilter !== 'Todas' && section !== graphicsSectionFilter) {
      continue
    }
    const label = meta?.label ?? def.label
    const desc = meta?.description ?? def.description
    if (
      query &&
      !label.toLowerCase().includes(query) &&
      !desc.toLowerCase().includes(query) &&
      !def.key.toLowerCase().includes(query)
    ) {
      continue
    }
    const list = bySection.get(section) ?? []
    list.push(def)
    bySection.set(section, list)
  }

  return order
    .map((section) => ({ section, items: bySection.get(section) ?? [] }))
    .filter((g) => g.items.length > 0)
}

function formatVram(bytes: number | null): string {
  if (!bytes || bytes <= 0) return 'Desconhecida'
  const gb = bytes / (1024 * 1024 * 1024)
  return `${gb.toFixed(1)} GB`
}

function renderPalmBackdrop(): string {
  return `
    <svg class="palm-backdrop" viewBox="0 0 520 420" fill="none" aria-hidden="true">
      <g fill="#251334">
        <path d="M366 420 C368 355 373 292 380 232 L391 234 C385 294 381 356 382 420 Z"/>
        <path d="M385 236 C362 212 332 204 298 214 C330 218 358 228 381 244 Z"/>
        <path d="M384 234 C354 198 324 182 288 184 C324 196 354 214 378 238 Z"/>
        <path d="M386 232 C372 188 350 162 320 152 C348 172 368 198 381 232 Z"/>
        <path d="M388 232 C394 184 390 150 374 128 C384 156 384 192 382 230 Z"/>
        <path d="M390 234 C412 192 434 166 462 154 C434 176 410 202 392 238 Z"/>
        <path d="M390 236 C422 208 456 196 492 200 C456 208 424 220 392 242 Z"/>
        <path d="M389 239 C420 228 454 234 486 254 C452 246 420 242 389 246 Z"/>
        <path d="M383 242 C352 238 326 252 308 278 C330 262 356 252 382 249 Z"/>
      </g>
      <g fill="#2b173c">
        <path d="M468 420 C470 364 474 316 480 272 L490 274 C484 318 481 366 482 420 Z"/>
        <path d="M484 274 C458 252 432 246 402 256 C432 258 456 268 480 282 Z"/>
        <path d="M485 272 C464 240 440 222 412 220 C440 232 462 250 481 274 Z"/>
        <path d="M486 271 C482 232 472 204 452 188 C468 210 476 238 481 270 Z"/>
        <path d="M488 272 C502 240 512 220 524 206 C512 226 500 248 490 276 Z"/>
        <path d="M488 276 C508 264 522 264 532 270 C518 272 504 276 489 282 Z"/>
        <path d="M482 280 C456 276 434 290 418 312 C438 298 460 288 482 286 Z"/>
      </g>
      <g fill="#311b44" opacity="0.72">
        <path d="M294 420 C296 382 299 348 304 316 L311 317 C307 348 304 382 305 420 Z"/>
        <path d="M306 318 C286 302 264 298 242 306 C264 307 284 314 303 324 Z"/>
        <path d="M307 316 C294 292 276 280 256 278 C276 286 292 300 305 318 Z"/>
        <path d="M308 316 C312 288 308 266 298 252 C304 270 306 292 305 314 Z"/>
        <path d="M310 317 C326 294 342 282 362 276 C342 288 326 302 311 320 Z"/>
        <path d="M310 320 C332 310 352 312 372 322 C350 320 330 319 310 325 Z"/>
      </g>
    </svg>
  `
}

function registerItem(item: Omit<InspectorItem, 'index' | 'total'>): string {
  const full: InspectorItem = {
    ...item,
    index: inspectorItems.length + 1,
    total: 0,
  }
  inspectorItems.push(full)
  inspectorById.set(full.id, full)
  return full.id
}

function finalizeInspectorTotals(): void {
  const total = inspectorItems.length
  for (const item of inspectorItems) {
    item.total = total
  }
  if (!focusedId || !inspectorById.has(focusedId)) {
    focusedId = inspectorItems[0]?.id ?? null
  }
}

function isBinaryChoices(choices: string[]): { offVal: string; onVal: string } | null {
  if (choices.length !== 2) return null
  const norm = choices.map((c) => c.trim().toLowerCase())
  if (norm.includes('off') && norm.includes('on')) {
    return {
      offVal: choices[norm.indexOf('off')],
      onVal: choices[norm.indexOf('on')],
    }
  }
  if (norm.includes('0') && norm.includes('1')) {
    return {
      offVal: choices[norm.indexOf('0')],
      onVal: choices[norm.indexOf('1')],
    }
  }
  if (norm.includes('disabled') && norm.includes('enabled')) {
    return {
      offVal: choices[norm.indexOf('disabled')],
      onVal: choices[norm.indexOf('enabled')],
    }
  }
  return null
}

function isSliderChoices(key: string, choices: string[]): boolean {
  if (choices.length < 4) return false
  if (key === 'resolution' || key === 'frame_rate' || key === 'desired_fps') return false
  if (key.startsWith('water_reflection_res')) return false
  return choices.every((c) => /^-?\d+(\.\d+)?%?$/.test(c.trim()))
}

function inferDefaultSliderIndex(def: Definition): number {
  if (!def.defaultDetail) return 0
  const norm = def.defaultDetail.trim().toLowerCase()
  const idx = def.choices.findIndex((c) => c.trim().toLowerCase() === norm)
  if (idx >= 0) return idx
  const numMatch = norm.match(/-?\d+(\.\d+)?%?/)
  if (numMatch) {
    const idx2 = def.choices.findIndex((c) => c.trim().toLowerCase() === numMatch[0])
    if (idx2 >= 0) return idx2
  }
  return 0
}

function inferDefaultBoolState(defaultDetail: string | null): boolean {
  if (!defaultDetail) return true
  const norm = defaultDetail.trim().toLowerCase()
  return !(norm.startsWith('off') || norm.startsWith('0') || norm.includes('deslig'))
}

function renderToggleControl(opts: {
  id: string
  checked: boolean
  labelText: string
  attr: string
}): string {
  return `
    <div class="vice-toggle-wrap">
      <span class="vice-toggle-text">${esc(opts.labelText)}</span>
      <button type="button" class="vice-toggle${opts.checked ? ' on' : ''}" ${opts.attr} data-row-focus="${esc(opts.id)}" aria-pressed="${opts.checked ? 'true' : 'false'}">
        <span class="vice-toggle-knob"></span>
      </button>
    </div>
  `
}

function renderSliderControl(opts: {
  id: string
  min: number
  max: number
  step: number
  value: number
  displayText: string
  attr: string
}): string {
  const span = Math.max(1e-9, opts.max - opts.min)
  const pct = Math.max(0, Math.min(100, ((opts.value - opts.min) / span) * 100))
  return `
    <div class="vice-slider-wrap">
      <input
        type="range"
        class="vice-slider-range"
        min="${opts.min}"
        max="${opts.max}"
        step="${opts.step}"
        value="${opts.value}"
        style="--pct:${pct.toFixed(1)}%"
        ${opts.attr}
        data-row-focus="${esc(opts.id)}"
      />
      <span class="vice-slider-val">${esc(opts.displayText)}</span>
    </div>
  `
}

function renderCycleControl(opts: {
  id: string
  options: { value: string; label: string }[]
  currentValue: string
  kindAttr: string
}): string {
  let idx = opts.options.findIndex((o) => o.value === opts.currentValue)
  if (idx < 0) idx = 0
  const curLabel = opts.options[idx]?.label ?? opts.currentValue
  return `
    <div class="vice-cycle">
      <button type="button" class="vice-chevron" data-cycle-dir="-1" ${opts.kindAttr} data-row-focus="${esc(opts.id)}" title="Anterior">&lsaquo;</button>
      <div class="vice-cycle-readout" title="Clique para escolher na lista">
        <span class="vice-cycle-val">${esc(curLabel)}</span>
        <span class="vice-cycle-idx">${idx + 1} / ${opts.options.length}</span>
        <select class="vice-cycle-select" ${opts.kindAttr} data-row-focus="${esc(opts.id)}">
          ${opts.options
            .map(
              (o) =>
                `<option value="${esc(o.value)}"${o.value === opts.currentValue ? ' selected' : ''}>${esc(o.label)}</option>`,
            )
            .join('')}
        </select>
      </div>
      <button type="button" class="vice-chevron" data-cycle-dir="1" ${opts.kindAttr} data-row-focus="${esc(opts.id)}" title="Proximo">&rsaquo;</button>
    </div>
  `
}

function renderTitleStrip(): string {
  return `
    <div class="title-strip">
      <div class="title-strip-actions">
        <button type="button" class="win-btn" data-win="min" title="Minimizar" aria-label="Minimizar">
          <svg width="11" height="11" viewBox="0 0 12 12"><rect x="2" y="5.5" width="8" height="1.2" fill="currentColor"/></svg>
        </button>
        <button type="button" class="win-btn" data-win="max" title="Maximizar" aria-label="Maximizar">
          <svg width="11" height="11" viewBox="0 0 12 12"><rect x="2.2" y="2.2" width="7.6" height="7.6" fill="none" stroke="currentColor" stroke-width="1.2"/></svg>
        </button>
        <button type="button" class="win-btn close" data-win="close" title="Fechar" aria-label="Fechar">
          <svg width="11" height="11" viewBox="0 0 12 12"><path d="M2.5 2.5L9.5 9.5M9.5 2.5L2.5 9.5" stroke="currentColor" stroke-width="1.3"/></svg>
        </button>
      </div>
    </div>
  `
}

function renderHeader(): string {
  const version = boot?.appVersion ?? '0.6.1'
  const missingRuntimes = packages.filter((p) => p.status === 'Missing').length
  const customSettingsCount = Object.keys(settingsValues).length
  const isBusy = Boolean(processStatus?.active)

  const statusText = processStatus?.active
    ? processStatus.message
    : missingRuntimes > 0
      ? `${missingRuntimes} runtime(s) pendente(s) na aba Runtimes`
      : config
        ? `${config.launch.console === 'series-s' ? 'Series S' : 'Series X'} | ${config.launch.resolution === 'default' ? 'Res. Padrao' : config.launch.resolution} | RT ${config.launch.rt === 'off' ? 'Desligado' : 'Hardware'}`
        : 'Carregando configuracao...'

  return `
    <header class="vice-header">
      <div class="vice-header-left">
        <div class="vice-title-row">
          <h1 class="vice-title">Apex Launcher</h1>
          <span class="vice-version">v${esc(version)}</span>
        </div>
        <nav class="vice-tabstrip" aria-label="Abas principais">
          <button type="button" class="tab-nav-cap" data-tab-step="-1" title="Aba anterior (Alt+Seta Esquerda)">Q</button>
          ${TABS.map((t) => {
            let badge = ''
            if (t.id === 'runtimes' && packages.length > 0) {
              badge = missingRuntimes > 0 ? `${missingRuntimes}` : 'OK'
            } else if (t.id === 'graphics' && customSettingsCount > 0) {
              badge = `${customSettingsCount}`
            } else if (t.id === 'console' && logs.length > 0) {
              badge = `${logs.length}`
            }
            return `
              <button type="button" class="vice-tab${activeTab === t.id ? ' active' : ''}" data-tab="${t.id}">
                <span class="vice-tab-inner">
                  <span>${esc(t.label)}</span>
                  ${badge ? `<span class="tab-badge">${esc(badge)}</span>` : ''}
                </span>
              </button>
            `
          }).join('')}
          <button type="button" class="tab-nav-cap" data-tab-step="1" title="Proxima aba (Alt+Seta Direita)">E</button>
        </nav>
      </div>
      <div class="vice-header-right">
        <div class="vice-status-line">${esc(statusText)}</div>
        <div class="vice-quick-actions">
          ${
            isBusy
              ? `<button type="button" class="vice-btn vice-btn-danger" data-action="stop-process">Parar Processo</button>`
              : `<button type="button" class="vice-btn" data-action="start-shaders">Preparar Shaders</button>
                 <button type="button" class="vice-btn vice-btn-primary" data-action="start-play">Iniciar Jogo</button>`
          }
        </div>
      </div>
    </header>
  `
}

function renderSettingRows(groups: { section: string; items: Definition[] }[]): string {
  if (groups.length === 0) {
    return `<div class="empty-note">Nenhuma configuracao encontrada para o filtro atual.</div>`
  }
  return groups
    .map(
      (g) => `
      <div class="setting-group">
        <div class="section-heading">${esc(g.section)}</div>
        ${g.items
          .map((def) => {
            const meta = SETTING_CATALOG[def.key]
            const label = meta?.label ?? def.label
            const desc = meta?.description ?? def.description
            const cur = settingCurrentValue(def)
            const isChanged = cur !== 'default'
            const isLaunch = def.launchOnly && def.key === 'resolution'
            const id = `setting:${def.key}`

            registerItem({
              id,
              title: label,
              description: desc,
              resetSettingKey: isLaunch ? undefined : def.key,
              resetLaunchField: isLaunch ? 'resolution' : undefined,
              isChanged,
              meta: [
                {
                  label: 'Valor Atual',
                  value: cur === 'default' ? `Padrao (${def.defaultDetail ?? 'Motor'})` : formatChoiceLabel(cur),
                },
                { label: 'Padrao do Motor', value: def.defaultDetail ?? 'Automatico' },
                { label: 'Chave Engine', value: def.key },
                ...(def.launchOnly ? [{ label: 'Aplicacao', value: 'Requer reiniciar o jogo' }] : []),
              ],
            })

            const bin = !isLaunch ? isBinaryChoices(def.choices) : null
            let controlHtml = ''

            if (bin) {
              const activeVal = cur === 'default' ? (inferDefaultBoolState(def.defaultDetail) ? bin.onVal : bin.offVal) : cur
              const isOn = activeVal === bin.onVal
              const labelText = cur === 'default' ? 'Padrao' : isOn ? 'Ligado' : 'Desligado'
              controlHtml = renderToggleControl({
                id,
                checked: isOn,
                labelText,
                attr: `data-setting-toggle="${esc(def.key)}" data-on-val="${esc(bin.onVal)}" data-off-val="${esc(bin.offVal)}"`,
              })
            } else if (!isLaunch && isSliderChoices(def.key, def.choices)) {
              const curIdx =
                cur === 'default'
                  ? inferDefaultSliderIndex(def)
                  : Math.max(0, def.choices.indexOf(cur))
              const displayText = cur === 'default' ? `Padrao (${def.choices[curIdx]})` : formatChoiceLabel(cur)
              controlHtml = renderSliderControl({
                id,
                min: 0,
                max: def.choices.length - 1,
                step: 1,
                value: curIdx,
                displayText,
                attr: `data-setting-slider="${esc(def.key)}"`,
              })
            } else {
              const options = [
                { value: 'default', label: `Padrao (${def.defaultDetail ?? 'Motor'})` },
                ...def.choices.map((ch) => ({ value: ch, label: formatChoiceLabel(ch) })),
              ]
              controlHtml = renderCycleControl({
                id,
                options,
                currentValue: cur,
                kindAttr: `data-setting="${esc(def.key)}" data-launch="${def.launchOnly ? '1' : '0'}"`,
              })
            }

            return `
              <div class="vice-row${focusedId === id ? ' selected' : ''}" data-focus-id="${esc(id)}">
                <div class="vice-row-info">
                  <div class="vice-row-label">
                    <span>${esc(label)}</span>
                    ${isChanged ? '<span class="row-tag changed">Editado</span>' : ''}
                    ${def.launchOnly ? '<span class="row-tag">Inicio</span>' : ''}
                  </div>
                </div>
                <div class="vice-row-control">
                  ${controlHtml}
                </div>
              </div>
            `
          })
          .join('')}
      </div>
    `,
    )
    .join('')
}

function renderHomeTab(): string {
  if (!config) return ''
  const isBusy = Boolean(processStatus?.active)
  const missingCount = packages.filter((p) => p.status === 'Missing').length

  const idPlay = registerItem({
    id: 'home:play',
    title: isBusy ? 'Processo em Execucao' : 'Iniciar Jogo e Compilacao',
    description:
      'Inicia o executavel do motor com as opcoes configuradas em Video, Graficos, Desempenho e Controles. Use Preparar Shaders antes da primeira partida para evitar engasgos.',
    meta: [
      { label: 'Perfil Ativo', value: config.launch.console === 'series-s' ? 'Xbox Series S' : 'Xbox Series X' },
      { label: 'Resolucao', value: config.launch.resolution },
      { label: 'Ray Tracing', value: config.launch.rt === 'off' ? 'Desligado' : 'Hardware DXR' },
    ],
  })

  const idRuntimes = registerItem({
    id: 'home:runtimes',
    title: 'Runtimes Externos',
    description:
      'Bibliotecas obrigatorias e opcionais usadas pelo motor (D3D12 Agility SDK, SDL3, NVIDIA DLSS, Streamline, AMD FSR, Intel XeSS). Verifique na aba Runtimes se houver arquivos pendentes.',
    meta: [
      { label: 'Verificados', value: `${packages.length - missingCount} de ${packages.length}` },
      { label: 'Pendentes', value: `${missingCount}` },
    ],
  })

  const progressPct =
    processStatus?.done != null && processStatus.total && processStatus.total > 0
      ? Math.min(100, Math.round((processStatus.done / processStatus.total) * 100))
      : null

  const pathMeta: { key: keyof Paths; title: string; desc: string; isFile: boolean }[] = [
    {
      key: 'gameDir',
      title: 'Pasta do Jogo (game_scarlett_master.exe)',
      desc: 'Diretorio principal contendo os arquivos originais do jogo e executavel base.',
      isFile: false,
    },
    {
      key: 'larpExe',
      title: 'Executavel do Motor (apex-core.exe / vodka.exe)',
      desc: 'Camada executavel que roda o jogo com otimizacoes de GPU, shaders e controles.',
      isFile: true,
    },
    {
      key: 'dataDir',
      title: 'Pasta de Dados e Saves',
      desc: 'Onde ficam armazenados os saves e o arquivo settings.ini com suas configuracoes graficas.',
      isFile: false,
    },
    {
      key: 'cacheDir',
      title: 'Cache de Shaders e Pipelines',
      desc: 'Pasta onde os shaders e pipelines compilados ficam gravados entre sessoes.',
      isFile: false,
    },
    {
      key: 'bindings',
      title: 'Arquivo bindings.ini (Opcional)',
      desc: 'Caminho personalizado do arquivo de mapeamento de teclado e mouse estilo MiniXS.',
      isFile: true,
    },
    {
      key: 'shaderReplace',
      title: 'Pasta shader-replace (Opcional)',
      desc: 'Pasta contendo substituicoes de shaders DXIL usadas pelo motor.',
      isFile: false,
    },
  ]

  return `
    <div class="setting-group">
      <div class="section-heading">Inicializacao e Status</div>
      <div class="vice-row${focusedId === idPlay ? ' selected' : ''}" data-focus-id="${esc(idPlay)}">
        <div class="vice-row-info">
          <div class="vice-row-label">${isBusy ? 'Execucao Ativa' : 'Executar Jogo / Shaders'}</div>
          <div class="vice-row-sub">${
            processStatus?.active
              ? esc(processStatus.message)
              : 'Inicie direto ou compile pipelines antes de jogar.'
          }</div>
          ${
            progressPct !== null
              ? `<div class="progress-track"><div class="progress-fill" style="width:${progressPct}%"></div></div>`
              : ''
          }
        </div>
        <div class="vice-row-control">
          ${
            isBusy
              ? `<button type="button" class="vice-btn vice-btn-danger vice-btn-sm" data-action="stop-process">Parar</button>`
              : `<button type="button" class="vice-btn vice-btn-sm" data-action="start-shaders">Shaders</button>
                 <button type="button" class="vice-btn vice-btn-primary vice-btn-sm" data-action="start-play">Jogar</button>`
          }
        </div>
      </div>

      <div class="vice-row${focusedId === idRuntimes ? ' selected' : ''}" data-focus-id="${esc(idRuntimes)}">
        <div class="vice-row-info">
          <div class="vice-row-label">Runtimes e DLLs Externas</div>
          <div class="vice-row-sub">${packages.length - missingCount} de ${packages.length} pacotes verificados</div>
        </div>
        <div class="vice-row-control">
          <button type="button" class="vice-btn vice-btn-sm" data-goto="runtimes">Gerenciar</button>
        </div>
      </div>
    </div>

    <div class="setting-group">
      <div class="section-heading">Diretorios e Executaveis</div>
      ${pathMeta
        .map((item) => {
          const st = pathStates[item.key]
          const val = config!.paths[item.key] || '(Nao definido)'
          const id = registerItem({
            id: `path:${item.key}`,
            title: item.title,
            description: item.desc,
            meta: [
              { label: 'Caminho', value: val },
              { label: 'Validacao', value: st?.detail ?? 'Verificando...' },
            ],
          })
          const dotClass =
            st?.state === 'ok'
              ? 'dot-ok'
              : st?.state === 'optional'
                ? 'dot-warn'
                : 'dot-bad'
          return `
            <div class="vice-row${focusedId === id ? ' selected' : ''}" data-focus-id="${esc(id)}">
              <div class="vice-row-info">
                <div class="vice-row-label">
                  <span class="status-dot ${dotClass}"></span>
                  <span>${esc(item.title)}</span>
                </div>
                <div class="vice-row-sub">${esc(val)}</div>
              </div>
              <div class="vice-row-control">
                ${
                  (item.key === 'bindings' || item.key === 'shaderReplace') && config!.paths[item.key]
                    ? `<button type="button" class="vice-btn vice-btn-sm" data-clear-path="${item.key}" data-row-focus="${esc(id)}" title="Voltar para deteccao automatica">Auto</button>`
                    : ''
                }
                <button type="button" class="vice-btn vice-btn-sm" data-pick="${item.key}" data-pick-file="${item.isFile ? '1' : '0'}" data-row-focus="${esc(id)}">Selecionar</button>
              </div>
            </div>
          `
        })
        .join('')}
    </div>
  `
}

function renderVideoTab(): string {
  if (!config) return ''
  const query = settingSearch.trim().toLowerCase()

  const launchItems: {
    id: string
    title: string
    desc: string
    matchText: string
    isChanged: boolean
    resetField: string
    controlHtml: string
    curLabel: string
  }[] = []

  {
    const id = 'launch:dlssPreset'
    const opts = ['default', 'E', 'D', 'C', 'B', 'A', 'M', 'L', 'K', 'J'].map((v) => ({
      value: v,
      label: v === 'default' ? 'Padrao' : `Preset ${v}`,
    }))
    launchItems.push({
      id,
      title: 'Preset DLSS (Transformer / CNN)',
      desc: 'Presets A-E usam modelo CNN leve (recomendado em RTX 20/30); J, K, L, M usam Transformer mais pesado.',
      matchText: 'preset dlss transformer cnn rtx',
      isChanged: config.launch.dlssPreset !== 'default',
      resetField: 'dlssPreset',
      curLabel: config.launch.dlssPreset === 'default' ? 'Padrao' : `Preset ${config.launch.dlssPreset}`,
      controlHtml: renderCycleControl({
        id,
        options: opts,
        currentValue: config.launch.dlssPreset,
        kindAttr: 'data-launch-field="dlssPreset"',
      }),
    })
  }

  {
    const id = 'launch:dlssInt8'
    const rawOpts: [string, string][] = [
      ['off', 'Desligado'],
      ['auto-precision', 'Auto (Precisao)'],
      ['auto-performance', 'Auto (Desempenho)'],
      ['m-int8', 'Preset M INT8'],
      ['m-perf', 'Preset M Desempenho'],
      ['l-int8', 'Preset L INT8'],
      ['l-perf', 'Preset L Desempenho'],
    ]
    const opts = rawOpts.map(([value, label]) => ({ value, label }))
    launchItems.push({
      id,
      title: 'DLSS Quantizacao INT8',
      desc: 'Reduz uso de VRAM e acelera inferencia em GPUs com nucleos Tensor compativeis.',
      matchText: 'dlss quantizacao int8 tensor vram',
      isChanged: config.launch.dlssInt8 !== 'off',
      resetField: 'dlssInt8',
      curLabel: opts.find((o) => o.value === config!.launch.dlssInt8)?.label ?? config.launch.dlssInt8,
      controlHtml: renderCycleControl({
        id,
        options: opts,
        currentValue: config.launch.dlssInt8,
        kindAttr: 'data-launch-field="dlssInt8"',
      }),
    })
  }

  {
    const id = 'launch:vsync'
    launchItems.push({
      id,
      title: 'V-Sync na Apresentacao DXGI',
      desc: 'Sincroniza a fila de apresentacao do Windows junto com Allow Tearing opcional.',
      matchText: 'vsync sincronizacao apresentacao dxgi',
      isChanged: config.launch.vsync,
      resetField: 'vsync',
      curLabel: config.launch.vsync ? 'Ligado' : 'Desligado',
      controlHtml: renderToggleControl({
        id,
        checked: config.launch.vsync,
        labelText: config.launch.vsync ? 'Ligado' : 'Desligado',
        attr: 'data-launch-bool="vsync"',
      }),
    })
  }

  {
    const id = 'launch:allowTearing'
    launchItems.push({
      id,
      title: 'Allow Tearing (Modo Baixa Latencia)',
      desc: 'Permite apresentacao imediata sem espera de V-Blank quando V-Sync esta desligado.',
      matchText: 'allow tearing baixa latencia vblank',
      isChanged: !config.launch.allowTearing,
      resetField: 'allowTearing',
      curLabel: config.launch.allowTearing ? 'Ligado' : 'Desligado',
      controlHtml: renderToggleControl({
        id,
        checked: config.launch.allowTearing,
        labelText: config.launch.allowTearing ? 'Ligado' : 'Desligado',
        attr: 'data-launch-bool="allowTearing"',
      }),
    })
  }

  {
    const id = 'launch:ultrawide'
    launchItems.push({
      id,
      title: 'Patches Ultrawide (21:9 / 32:9)',
      desc: 'Ativa proporcoes estendidas de camera, HUD e pools de renderizacao.',
      matchText: 'ultrawide 21:9 32:9 hud camera',
      isChanged: config.launch.ultrawide,
      resetField: 'ultrawide',
      curLabel: config.launch.ultrawide ? 'Ligado' : 'Desligado',
      controlHtml: renderToggleControl({
        id,
        checked: config.launch.ultrawide,
        labelText: config.launch.ultrawide ? 'Ligado' : 'Desligado',
        attr: 'data-launch-bool="ultrawide"',
      }),
    })
  }

  const filteredLaunch = launchItems.filter(
    (item) =>
      !query ||
      item.title.toLowerCase().includes(query) ||
      item.desc.toLowerCase().includes(query) ||
      item.matchText.includes(query),
  )

  const launchHtml =
    filteredLaunch.length === 0
      ? ''
      : `
      <div class="setting-group">
        <div class="section-heading">Opcoes de Lancamento de Video e DLSS</div>
        ${filteredLaunch
          .map((item) => {
            registerItem({
              id: item.id,
              title: item.title,
              description: item.desc,
              resetLaunchField: item.resetField,
              isChanged: item.isChanged,
              meta: [
                { label: 'Valor Atual', value: item.curLabel },
                { label: 'Aplicacao', value: 'Ao iniciar o jogo' },
              ],
            })
            return `
              <div class="vice-row${focusedId === item.id ? ' selected' : ''}" data-focus-id="${esc(item.id)}">
                <div class="vice-row-info">
                  <div class="vice-row-label">
                    <span>${esc(item.title)}</span>
                    ${item.isChanged ? '<span class="row-tag changed">Editado</span>' : ''}
                    <span class="row-tag">Inicio</span>
                  </div>
                </div>
                <div class="vice-row-control">
                  ${item.controlHtml}
                </div>
              </div>
            `
          })
          .join('')}
      </div>
    `

  const groups = getDefinitionsForTab('video')
  const engineHtml = renderSettingRows(groups)

  if (!launchHtml && groups.length === 0) {
    return `<div class="empty-note">Nenhuma configuracao encontrada para o filtro atual.</div>`
  }
  return `${launchHtml}${groups.length > 0 ? engineHtml : ''}`
}

function renderGraphicsTab(): string {
  const groups = getDefinitionsForTab('graphics')
  return renderSettingRows(groups)
}

function renderPerformanceTab(): string {
  if (!config) return ''
  const query = settingSearch.trim().toLowerCase()

  const filteredPresets = PERFORMANCE_PRESETS.filter(
    (p) =>
      !query ||
      p.title.toLowerCase().includes(query) ||
      p.subtitle.toLowerCase().includes(query) ||
      p.details.toLowerCase().includes(query),
  )

  const presetsHtml =
    filteredPresets.length === 0
      ? ''
      : `
      <div class="setting-group">
        <div class="section-heading">Perfis Prontos (1 Clique)</div>
        ${filteredPresets
          .map((preset) => {
            const id = registerItem({
              id: `preset:${preset.id}`,
              title: preset.title,
              description: preset.details,
              meta: [
                { label: 'Resumo', value: preset.subtitle },
                {
                  label: 'Tipo',
                  value: preset.id === 'reset' ? 'Restauracao Completa' : 'Otimizacao Automatica',
                },
              ],
            })
            return `
              <div class="vice-row${focusedId === id ? ' selected' : ''}" data-focus-id="${esc(id)}">
                <div class="vice-row-info">
                  <div class="vice-row-label">${esc(preset.title)}</div>
                  <div class="vice-row-sub">${esc(preset.subtitle)}</div>
                </div>
                <div class="vice-row-control">
                  <button type="button" class="vice-btn vice-btn-primary vice-btn-sm" data-preset="${preset.id}" data-row-focus="${esc(id)}">Aplicar</button>
                </div>
              </div>
            `
          })
          .join('')}
      </div>
    `

  const memRows: {
    id: string
    title: string
    desc: string
    matchText: string
    resetField: string
    curLabel: string
    controlHtml: string
  }[] = [
    {
      id: 'launch:console',
      title: 'Perfil de Console',
      desc: 'Series S reduz cargas de geometria/sombras (~3,9 GB base); Series X usa ativos completos.',
      matchText: 'console series s x memoria geometria',
      resetField: 'console',
      curLabel: config.launch.console === 'series-s' ? 'Xbox Series S (Mais Leve)' : 'Xbox Series X (Completo)',
      controlHtml: renderCycleControl({
        id: 'launch:console',
        options: [
          { value: 'series-s', label: 'Xbox Series S' },
          { value: 'series-x', label: 'Xbox Series X' },
        ],
        currentValue: config.launch.console,
        kindAttr: 'data-launch-field="console"',
      }),
    },
    {
      id: 'launch:rt',
      title: 'Ray Tracing da Camada',
      desc: 'Hardware DXR 1.1 e necessario para iluminacao correta de interiores e cutscenes; Desligado economiza VRAM mas escurece interiores.',
      matchText: 'ray tracing rt bvh tlas dxr',
      resetField: 'rt',
      curLabel: config.launch.rt === 'off' ? 'Desligado' : 'Hardware DXR 1.1',
      controlHtml: renderCycleControl({
        id: 'launch:rt',
        options: [
          { value: 'off', label: 'Desligado (Mais FPS)' },
          { value: 'hardware', label: 'Hardware DXR 1.1' },
        ],
        currentValue: config.launch.rt,
        kindAttr: 'data-launch-field="rt"',
      }),
    },
    {
      id: 'launch:streamBudget',
      title: 'Orcamento de Streaming (Stream Budget MB)',
      desc: 'Limite alvo do pool de streaming (ex: 1280 MB para 4 GB VRAM). Deixe vazio para automatico.',
      matchText: 'stream budget orcamento streaming mb',
      resetField: 'streamBudget',
      curLabel: config.launch.streamBudget != null ? `${config.launch.streamBudget} MB` : 'Automatico',
      controlHtml: `<input class="vice-input" type="number" min="256" max="16384" placeholder="Auto" value="${config.launch.streamBudget ?? ''}" data-launch-num="streamBudget" data-row-focus="launch:streamBudget" />`,
    },
    {
      id: 'launch:cardBudget',
      title: 'Limite da GPU (Card Budget MB)',
      desc: 'Sobrescreve manualmente o teto de VRAM reportado pelo DXGI. Vazio usa o automatico.',
      matchText: 'card budget limite gpu vram dxgi',
      resetField: 'cardBudget',
      curLabel: config.launch.cardBudget != null ? `${config.launch.cardBudget} MB` : 'Automatico',
      controlHtml: `<input class="vice-input" type="number" min="1024" max="32768" placeholder="Auto" value="${config.launch.cardBudget ?? ''}" data-launch-num="cardBudget" data-row-focus="launch:cardBudget" />`,
    },
    {
      id: 'launch:keptMipsMb',
      title: 'Mips Retidos em Cache (MB)',
      desc: 'Quantidade de mips mantidos em cache na VRAM (ex: 64 MB em 4 GB VRAM).',
      matchText: 'kept mips cache vram',
      resetField: 'keptMipsMb',
      curLabel: config.launch.keptMipsMb != null ? `${config.launch.keptMipsMb} MB` : 'Automatico',
      controlHtml: `<input class="vice-input" type="number" min="0" max="2048" placeholder="Auto" value="${config.launch.keptMipsMb ?? ''}" data-launch-num="keptMipsMb" data-row-focus="launch:keptMipsMb" />`,
    },
    {
      id: 'launch:subrenderWorkers',
      title: 'Threads de Compilacao (Subrender Workers)',
      desc: 'Define quantos workers paralelizam criacao de pipelines (5 a 8).',
      matchText: 'subrender workers threads compilacao pipelines',
      resetField: 'subrenderWorkers',
      curLabel: `${config.launch.subrenderWorkers} workers`,
      controlHtml: renderSliderControl({
        id: 'launch:subrenderWorkers',
        min: 5,
        max: 8,
        step: 1,
        value: Math.min(8, Math.max(5, config.launch.subrenderWorkers)),
        displayText: `${config.launch.subrenderWorkers} workers`,
        attr: 'data-launch-slider="subrenderWorkers"',
      }),
    },
    {
      id: 'launch:perfOverlay',
      title: 'Overlay de Desempenho no Jogo (F9)',
      desc: 'Mostra FPS, frame-time, CPU, RAM e detalhamento de memoria VRAM ao vivo.',
      matchText: 'overlay desempenho f9 fps vram',
      resetField: 'perfOverlay',
      curLabel: config.launch.perfOverlay ? 'Ligado' : 'Desligado',
      controlHtml: renderToggleControl({
        id: 'launch:perfOverlay',
        checked: config.launch.perfOverlay,
        labelText: config.launch.perfOverlay ? 'Ligado' : 'Desligado',
        attr: 'data-launch-bool="perfOverlay"',
      }),
    },
    {
      id: 'launch:skipIntro',
      title: 'Pular Introducao / Video Inicial',
      desc: 'Inicia o jogo diretamente sem reproduzir videos Bink iniciais.',
      matchText: 'pular introducao video bink skip intro',
      resetField: 'skipIntro',
      curLabel: config.launch.skipIntro ? 'Ligado' : 'Desligado',
      controlHtml: renderToggleControl({
        id: 'launch:skipIntro',
        checked: config.launch.skipIntro,
        labelText: config.launch.skipIntro ? 'Ligado' : 'Desligado',
        attr: 'data-launch-bool="skipIntro"',
      }),
    },
    {
      id: 'launch:autoMinimize',
      title: 'Minimizar Launcher ao Jogar',
      desc: 'Minimiza esta janela automaticamente quando o jogo abre.',
      matchText: 'minimizar launcher automatico',
      resetField: 'autoMinimize',
      curLabel: config.launch.autoMinimize ? 'Ligado' : 'Desligado',
      controlHtml: renderToggleControl({
        id: 'launch:autoMinimize',
        checked: config.launch.autoMinimize,
        labelText: config.launch.autoMinimize ? 'Ligado' : 'Desligado',
        attr: 'data-launch-bool="autoMinimize"',
      }),
    },
    {
      id: 'launch:asyncCompute',
      title: 'Async Compute (Fila Assincrona GPU)',
      desc: 'Executa passes de computacao em fila separada na GPU em paralelo com a fila grafica.',
      matchText: 'async compute fila assincrona gpu',
      resetField: 'asyncCompute',
      curLabel: config.launch.asyncCompute ? 'Ligado' : 'Desligado',
      controlHtml: renderToggleControl({
        id: 'launch:asyncCompute',
        checked: config.launch.asyncCompute,
        labelText: config.launch.asyncCompute ? 'Ligado' : 'Desligado',
        attr: 'data-launch-bool="asyncCompute"',
      }),
    },
    {
      id: 'launch:lazyPipelines',
      title: 'Pipelines Sob Demanda (Menos RAM)',
      desc: 'Adia pre-carregamento completo de pipelines no arranque para economizar memoria RAM.',
      matchText: 'lazy pipelines sob demanda ram memoria',
      resetField: 'lazyPipelines',
      curLabel: config.launch.lazyPipelines ? 'Ligado' : 'Desligado',
      controlHtml: renderToggleControl({
        id: 'launch:lazyPipelines',
        checked: config.launch.lazyPipelines,
        labelText: config.launch.lazyPipelines ? 'Ligado' : 'Desligado',
        attr: 'data-launch-bool="lazyPipelines"',
      }),
    },
    {
      id: 'launch:useMfgUnlocker',
      title: 'Desbloqueador MFG / Frame Gen (Streamline)',
      desc: 'Carrega MFGUnlocker.dll para Frame Generation multiplo; desligue para reduzir overhead quando Frame Gen estiver desligado.',
      matchText: 'mfg unlocker frame gen streamline dll',
      resetField: 'useMfgUnlocker',
      curLabel: config.launch.useMfgUnlocker ? 'Ligado' : 'Desligado',
      controlHtml: renderToggleControl({
        id: 'launch:useMfgUnlocker',
        checked: config.launch.useMfgUnlocker,
        labelText: config.launch.useMfgUnlocker ? 'Ligado' : 'Desligado',
        attr: 'data-launch-bool="useMfgUnlocker"',
      }),
    },
    {
      id: 'launch:submitAhead',
      title: 'Envio Assincrono em Thread Dedicada (Submit Ahead)',
      desc: 'Move a preparacao e envio das command lists DX12 para uma thread dedicada, aliviando a thread principal do jogo.',
      matchText: 'submit ahead envio assincrono thread dx12 cpu',
      resetField: 'submitAhead',
      curLabel: config.launch.submitAhead ? 'Ligado' : 'Desligado',
      controlHtml: renderToggleControl({
        id: 'launch:submitAhead',
        checked: config.launch.submitAhead,
        labelText: config.launch.submitAhead ? 'Ligado' : 'Desligado',
        attr: 'data-launch-bool="submitAhead"',
      }),
    },
    {
      id: 'launch:thinPcores',
      title: 'Fixar Tradutores DX12 nos P-Cores (CPUs Hibridas)',
      desc: 'Evita que tradutores de lista caiam nos E-cores lentos em processadores Intel 12a+ geracao, reduzindo esperas de CPU.',
      matchText: 'pcores ecores intel hibrido tradutores thin cores',
      resetField: 'thinPcores',
      curLabel: config.launch.thinPcores ? 'Ligado' : 'Desligado',
      controlHtml: renderToggleControl({
        id: 'launch:thinPcores',
        checked: config.launch.thinPcores,
        labelText: config.launch.thinPcores ? 'Ligado' : 'Desligado',
        attr: 'data-launch-bool="thinPcores"',
      }),
    },
    {
      id: 'launch:fastEarlySend',
      title: 'Envio Antecipado de Comandos a GPU (Overlap CPU/GPU)',
      desc: 'Divide submissoes grandes para a GPU comecar a renderizar antes da CPU terminar todo o quadro.',
      matchText: 'envio antecipado gpu overlap cpu send prepared',
      resetField: 'fastEarlySend',
      curLabel: config.launch.fastEarlySend ? 'Ligado' : 'Desligado',
      controlHtml: renderToggleControl({
        id: 'launch:fastEarlySend',
        checked: config.launch.fastEarlySend,
        labelText: config.launch.fastEarlySend ? 'Ligado' : 'Desligado',
        attr: 'data-launch-bool="fastEarlySend"',
      }),
    },
    {
      id: 'launch:compactTexBlocks',
      title: 'Blocos Compactos de Textura (16 MB - Menos VRAM Ociosa)',
      desc: 'Reduz o tamanho do bloco do alocador de 32 MB para 16 MB, liberando VRAM ociosa sem alterar qualidade visual.',
      matchText: 'blocos compactos textura 16 mb vram ociosa heap',
      resetField: 'compactTexBlocks',
      curLabel: config.launch.compactTexBlocks ? 'Ligado' : 'Desligado',
      controlHtml: renderToggleControl({
        id: 'launch:compactTexBlocks',
        checked: config.launch.compactTexBlocks,
        labelText: config.launch.compactTexBlocks ? 'Ligado' : 'Desligado',
        attr: 'data-launch-bool="compactTexBlocks"',
      }),
    },
    {
      id: 'launch:quietHitchLog',
      title: 'Silenciar Spam de Logs Hitch por Quadro',
      desc: 'Desativa alertas de frame lento por quadro durante gameplay normal para poupar CPU e IPC.',
      matchText: 'silenciar logs hitch stderr ipc cpu',
      resetField: 'quietHitchLog',
      curLabel: config.launch.quietHitchLog ? 'Ligado' : 'Desligado',
      controlHtml: renderToggleControl({
        id: 'launch:quietHitchLog',
        checked: config.launch.quietHitchLog,
        labelText: config.launch.quietHitchLog ? 'Ligado' : 'Desligado',
        attr: 'data-launch-bool="quietHitchLog"',
      }),
    },
    {
      id: 'launch:placeableOnPc',
      title: 'Manter Copies na RAM do PC (Economia ~630 MB VRAM)',
      desc: 'Mantem copias auxiliares na RAM do sistema em placas de 4 GB para reservar VRAM rapida as texturas, geometria e RT Hardware sem perda visual.',
      matchText: 'copies ram pc 4gb economia vram placeable',
      resetField: 'placeableOnPc',
      curLabel: config.launch.placeableOnPc ? 'Ligado' : 'Desligado',
      controlHtml: renderToggleControl({
        id: 'launch:placeableOnPc',
        checked: config.launch.placeableOnPc,
        labelText: config.launch.placeableOnPc ? 'Ligado' : 'Desligado',
        attr: 'data-launch-bool="placeableOnPc"',
      }),
    },
  ]

  const filteredMem = memRows.filter(
    (r) =>
      !query ||
      r.title.toLowerCase().includes(query) ||
      r.desc.toLowerCase().includes(query) ||
      r.matchText.includes(query),
  )

  const memHtml =
    filteredMem.length === 0
      ? ''
      : `
      <div class="setting-group">
        <div class="section-heading">Memoria, Console e Pipeline</div>
        ${filteredMem
          .map((item) => {
            registerItem({
              id: item.id,
              title: item.title,
              description: item.desc,
              resetLaunchField: item.resetField,
              meta: [
                { label: 'Valor Atual', value: item.curLabel },
                { label: 'Aplicacao', value: 'Ao iniciar o jogo' },
              ],
            })
            return `
              <div class="vice-row${focusedId === item.id ? ' selected' : ''}" data-focus-id="${esc(item.id)}">
                <div class="vice-row-info">
                  <div class="vice-row-label">${esc(item.title)}</div>
                </div>
                <div class="vice-row-control">
                  ${item.controlHtml}
                </div>
              </div>
            `
          })
          .join('')}
      </div>
    `

  const groups = getDefinitionsForTab('performance')
  const engineHtml = renderSettingRows(groups)

  if (!presetsHtml && !memHtml && groups.length === 0) {
    return `<div class="empty-note">Nenhuma configuracao encontrada para o filtro atual.</div>`
  }

  return `${presetsHtml}${memHtml}${groups.length > 0 ? engineHtml : ''}`
}

function renderControlsTab(): string {
  if (!bindingsPayload) {
    return `<div class="empty-note">Carregando arquivo bindings.ini...</div>`
  }
  const b = bindingsPayload.bindings

  const headerId = registerItem({
    id: 'bind:header',
    title: 'Mapeamento Estilo MiniXS (Mouse + Teclado)',
    description:
      'Configuracao direta em bindings.ini com mira nativa 1:1 sem delay e atalhos modernos para PC. Clique em qualquer tecla gravada para remove-la ou use + Tecla para mapear.',
    meta: [
      { label: 'Arquivo', value: bindingsPayload.path },
      { label: 'Estado', value: bindingsPayload.exists ? 'Salvo em disco' : 'Padrao em memoria' },
    ],
  })

  const sensPct = Math.max(0.0001, Math.min(0.01, b.aimSensitivity))

  const behaviorItems: {
    id: string
    title: string
    desc: string
    cur: string
    controlHtml: string
  }[] = [
    {
      id: 'bind:nativeAim',
      title: 'Mira Nativa 1:1 (Sem Delay)',
      desc: 'Injeta leitura raw-input 1:1 diretamente na camera sem passar por emulacao de stick.',
      cur: b.nativeAim ? 'Ligado' : 'Desligado',
      controlHtml: renderToggleControl({
        id: 'bind:nativeAim',
        checked: b.nativeAim,
        labelText: b.nativeAim ? 'Ligado' : 'Desligado',
        attr: 'data-bind-bool="nativeAim"',
      }),
    },
    {
      id: 'bind:aimSensitivity',
      title: 'Sensibilidade da Mira Nativa',
      desc: 'Padrao: 0.0015 (radianos por contagem do mouse). Ajuste de 0.0001 ate 0.0100.',
      cur: b.aimSensitivity.toFixed(4),
      controlHtml: renderSliderControl({
        id: 'bind:aimSensitivity',
        min: 0.0001,
        max: 0.01,
        step: 0.0001,
        value: sensPct,
        displayText: b.aimSensitivity.toFixed(4),
        attr: 'data-bind-slider="aimSensitivity"',
      }),
    },
    {
      id: 'bind:invertY',
      title: 'Inverter Eixo Y',
      desc: 'Inverte movimento vertical do mouse na camera.',
      cur: b.invertY ? 'Ligado' : 'Desligado',
      controlHtml: renderToggleControl({
        id: 'bind:invertY',
        checked: b.invertY,
        labelText: b.invertY ? 'Ligado' : 'Desligado',
        attr: 'data-bind-bool="invertY"',
      }),
    },
    {
      id: 'bind:menuMouse',
      title: 'Mouse em Menus e Mapa',
      desc: 'Habilita ponteiro real, clique, arraste e zoom no mapa e menus.',
      cur: b.menuMouse ? 'Ligado' : 'Desligado',
      controlHtml: renderToggleControl({
        id: 'bind:menuMouse',
        checked: b.menuMouse,
        labelText: b.menuMouse ? 'Ligado' : 'Desligado',
        attr: 'data-bind-bool="menuMouse"',
      }),
    },
    {
      id: 'bind:keyboardDriving',
      title: 'Direcao de Veiculos no Teclado (W/S)',
      desc: 'Usa W e S para acelerar e frear em carros e barcos.',
      cur: b.keyboardDriving ? 'Ligado' : 'Desligado',
      controlHtml: renderToggleControl({
        id: 'bind:keyboardDriving',
        checked: b.keyboardDriving,
        labelText: b.keyboardDriving ? 'Ligado' : 'Desligado',
        attr: 'data-bind-bool="keyboardDriving"',
      }),
    },
    {
      id: 'bind:vehicleAutoCenter',
      title: 'Auto-Centralizacao da Camera em Veiculos',
      desc: 'Auto aguarda movimento antes de recentralizar enquanto voce olha com o mouse.',
      cur: b.vehicleAutoCenter,
      controlHtml: renderCycleControl({
        id: 'bind:vehicleAutoCenter',
        options: [
          { value: 'auto', label: 'Automatico (1.5s)' },
          { value: 'off', label: 'Desligado' },
          { value: 'on', label: 'Original do Console' },
        ],
        currentValue: b.vehicleAutoCenter,
        kindAttr: 'data-bind-str="vehicleAutoCenter"',
      }),
    },
    {
      id: 'bind:prompts',
      title: 'Estilo de Icones na Tela (Prompts)',
      desc: 'Controla quais icones aparecem nos avisos e tutoriais do jogo.',
      cur: b.prompts,
      controlHtml: renderCycleControl({
        id: 'bind:prompts',
        options: [
          { value: 'auto', label: 'Automatico' },
          { value: 'keys', label: 'Teclado / Mouse' },
          { value: 'xbox', label: 'Xbox' },
          { value: 'playstation', label: 'PlayStation' },
        ],
        currentValue: b.prompts,
        kindAttr: 'data-bind-str="prompts"',
      }),
    },
    {
      id: 'bind:sprintMode',
      title: 'Modo de Corrida (SprintMode)',
      desc: 'Define como a tecla opcional Sprint aciona corrida no motor.',
      cur: b.sprintMode,
      controlHtml: renderCycleControl({
        id: 'bind:sprintMode',
        options: [
          { value: 'tap', label: 'Tap A' },
          { value: 'holda', label: 'Segurar A' },
          { value: 'click', label: 'Clique LS' },
          { value: 'hold', label: 'Segurar LS' },
        ],
        currentValue: b.sprintMode,
        kindAttr: 'data-bind-str="sprintMode"',
      }),
    },
    {
      id: 'bind:nativeActions',
      title: 'Acoes Nativas (Farois, Ombro, Mergulho)',
      desc: 'Ponte direta de PC para farois, troca de ombro, arremesso rapido e mira veicular.',
      cur: b.nativeActions ? 'Ligado' : 'Desligado',
      controlHtml: renderToggleControl({
        id: 'bind:nativeActions',
        checked: b.nativeActions,
        labelText: b.nativeActions ? 'Ligado' : 'Desligado',
        attr: 'data-bind-bool="nativeActions"',
      }),
    },
  ]

  return `
    <div class="setting-group">
      <div class="section-heading">Perfil e Restauracao</div>
      <div class="vice-row${focusedId === headerId ? ' selected' : ''}" data-focus-id="${esc(headerId)}">
        <div class="vice-row-info">
          <div class="vice-row-label">Mapeamento Estilo MiniXS (Mouse + Teclado)</div>
          <div class="vice-row-sub">${esc(bindingsPayload.path)}</div>
        </div>
        <div class="vice-row-control">
          <button type="button" class="vice-btn vice-btn-sm" data-action="reset-bindings" data-row-focus="${esc(headerId)}">Restaurar MiniXS</button>
        </div>
      </div>
    </div>

    <div class="setting-group">
      <div class="section-heading">Comportamento de Mouse, Camera e Direcao</div>
      ${behaviorItems
        .map((item) => {
          registerItem({
            id: item.id,
            title: item.title,
            description: item.desc,
            meta: [{ label: 'Valor Atual', value: item.cur }],
          })
          return `
            <div class="vice-row${focusedId === item.id ? ' selected' : ''}" data-focus-id="${esc(item.id)}">
              <div class="vice-row-info">
                <div class="vice-row-label">${esc(item.title)}</div>
              </div>
              <div class="vice-row-control">
                ${item.controlHtml}
              </div>
            </div>
          `
        })
        .join('')}
    </div>

    ${CONTROL_GROUPS.map(
      (grp) => `
      <div class="setting-group">
        <div class="section-heading">${esc(grp.title)}</div>
        ${grp.actions
          .map((act) => {
            const keys = b.keys[act.key] ?? []
            const isListening = captureAction === act.key
            const id = registerItem({
              id: `key:${act.key}`,
              title: act.label,
              description: `${act.description} Clique em qualquer tecla exibida na linha para remove-la, ou clique em + Tecla para gravar teclado/mouse.`,
              meta: [
                { label: 'Acao Engine', value: act.key },
                { label: 'Teclas Atuais', value: keys.length > 0 ? keys.join(', ') : 'Nenhuma' },
              ],
            })
            return `
              <div class="vice-row${focusedId === id ? ' selected' : ''}" data-focus-id="${esc(id)}">
                <div class="vice-row-info">
                  <div class="vice-row-label">${esc(act.label)}</div>
                </div>
                <div class="vice-row-control">
                  <div class="key-chip-wrap">
                    ${
                      keys.length === 0
                        ? `<span class="vice-row-sub">Nenhuma</span>`
                        : keys
                            .map(
                              (k, idx) =>
                                `<button type="button" class="key-chip" data-remove-key="${esc(act.key)}" data-key-idx="${idx}" data-row-focus="${esc(id)}" title="Clique para remover">${esc(k)}</button>`,
                            )
                            .join('')
                    }
                    <button type="button" class="vice-btn vice-btn-sm${isListening ? ' vice-btn-primary' : ''}" data-capture-key="${esc(act.key)}" data-row-focus="${esc(id)}">
                      ${isListening ? 'Pressione... (Esc)' : '+ Tecla'}
                    </button>
                  </div>
                </div>
              </div>
            `
          })
          .join('')}
      </div>
    `,
    ).join('')}
  `
}

function renderRuntimesTab(): string {
  const progressPct =
    runtimeProgress?.total && runtimeProgress.total > 0
      ? Math.min(100, Math.round((runtimeProgress.bytes / runtimeProgress.total) * 100))
      : null

  const summaryId = registerItem({
    id: 'rt:summary',
    title: 'Gerenciador de Runtimes e Bibliotecas Externas',
    description:
      'Baixa automaticamente D3D12 Agility SDK, SDL3, NVIDIA DLSS, Streamline, FSR e XeSS com verificacao SHA-256 na pasta do executavel do motor.',
    meta: [
      { label: 'Pacotes Monitorados', value: `${packages.length}` },
      { label: 'Pendentes', value: `${packages.filter((p) => p.status === 'Missing').length}` },
    ],
  })

  return `
    <div class="setting-group">
      <div class="section-heading">Acoes em Lote</div>
      <div class="vice-row${focusedId === summaryId ? ' selected' : ''}" data-focus-id="${esc(summaryId)}">
        <div class="vice-row-info">
          <div class="vice-row-label">Runtimes Externos (SHA-256)</div>
          <div class="vice-row-sub">${
            runtimeProgress
              ? esc(runtimeProgress.message)
              : 'Mantenha todas as DLLs obrigatorias e upscalers atualizados.'
          }</div>
          ${
            runtimeProgress && progressPct !== null
              ? `<div class="progress-track"><div class="progress-fill" style="width:${progressPct}%"></div></div>`
              : ''
          }
        </div>
        <div class="vice-row-control">
          <button type="button" class="vice-btn vice-btn-sm" data-action="refresh-runtimes" data-row-focus="${esc(summaryId)}"${installingRuntime ? ' disabled' : ''}>Atualizar</button>
          <button type="button" class="vice-btn vice-btn-primary vice-btn-sm" data-install-runtime="all" data-row-focus="${esc(summaryId)}"${installingRuntime ? ' disabled' : ''}>
            ${installingRuntime ? 'Baixando...' : 'Baixar Pendentes'}
          </button>
        </div>
      </div>
    </div>

    <div class="setting-group">
      <div class="section-heading">Pacotes (${packages.length})</div>
      ${
        packages.length === 0
          ? `<div class="empty-note">Defina o executavel do motor na aba Inicio ou clique em Atualizar.</div>`
          : packages
              .map((pkg) => {
                const badgeCls =
                  pkg.status === 'Verified'
                    ? 'badge-verified'
                    : pkg.status === 'Installed'
                      ? 'badge-installed'
                      : 'badge-missing'
                const statusLabel =
                  pkg.status === 'Verified'
                    ? 'Verificado'
                    : pkg.status === 'Installed'
                      ? 'Instalado'
                      : 'Faltando'
                const id = registerItem({
                  id: `rt:${pkg.id}`,
                  title: pkg.title,
                  description: pkg.detail,
                  meta: [
                    { label: 'Status', value: statusLabel },
                    { label: 'Pasta Destino', value: pkg.folder ? `${pkg.folder}/` : 'Raiz do executavel' },
                    ...(pkg.missing.length > 0
                      ? [{ label: 'Arquivos Ausentes', value: pkg.missing.join(', ') }]
                      : []),
                    ...(pkg.mismatched.length > 0
                      ? [{ label: 'Hash Divergente', value: pkg.mismatched.join(', ') }]
                      : []),
                  ],
                })
                return `
                  <div class="vice-row${focusedId === id ? ' selected' : ''}" data-focus-id="${esc(id)}">
                    <div class="vice-row-info">
                      <div class="vice-row-label">
                        <span>${esc(pkg.title)}</span>
                        <span class="runtime-badge ${badgeCls}">${statusLabel}</span>
                      </div>
                      <div class="vice-row-sub">${esc(pkg.folder ? `${pkg.folder}/ | ${pkg.detail}` : pkg.detail)}</div>
                    </div>
                    <div class="vice-row-control">
                      <button type="button" class="vice-btn vice-btn-sm" data-import-runtime="${esc(pkg.id)}" data-row-focus="${esc(id)}"${installingRuntime ? ' disabled' : ''}>Importar</button>
                      <button type="button" class="vice-btn vice-btn-primary vice-btn-sm" data-install-runtime="${esc(pkg.id)}" data-row-focus="${esc(id)}"${installingRuntime ? ' disabled' : ''}>
                        ${pkg.status === 'Verified' ? 'Reinstalar' : 'Baixar'}
                      </button>
                    </div>
                  </div>
                `
              })
              .join('')
      }
    </div>
  `
}

function renderConsoleTab(): string {
  const filtered = logs.filter((l) => logFilter === 'all' || l.category === logFilter)
  registerItem({
    id: 'console:main',
    title: 'Console e Diagnostico ao Vivo',
    description:
      'Exibe mensagens de inicializacao, carregamento de DLLs, compilacao de pipelines DXIL e erros de execucao em tempo real.',
    meta: [
      { label: 'Linhas Totais', value: `${logs.length}` },
      { label: 'Filtro Ativo', value: logFilter === 'all' ? 'Tudo' : logFilter === 'game' ? 'Jogo' : 'Shaders' },
    ],
  })
  return `
    <div class="console-box" id="console-scroll">
      ${
        filtered.length === 0
          ? `<div style="color:var(--fg-muted)">Nenhuma linha registrada nesta sessao ainda.</div>`
          : filtered
              .map((line) => {
                const cls =
                  line.source === 'stderr'
                    ? ' log-stderr'
                    : line.source === 'launcher'
                      ? ' log-launcher'
                      : ''
                return `<div class="log-line${cls}"><span class="log-meta">[${esc(line.timestamp)} ${esc(line.source)}]</span>${esc(line.text)}</div>`
              })
              .join('')
      }
    </div>
  `
}

function renderLeftToolbar(): string {
  if (activeTab === 'video' || activeTab === 'performance') {
    return `
      <div class="vice-toolbar">
        <div class="vice-toolbar-top">
          <input class="vice-search" type="search" id="setting-search" placeholder="Filtrar configuracao..." value="${esc(settingSearch)}" />
        </div>
      </div>
    `
  }
  if (activeTab === 'graphics') {
    const pills = ['Todas', ...SETTING_SECTIONS.graphics]
    return `
      <div class="vice-toolbar">
        <div class="vice-toolbar-top">
          <input class="vice-search" type="search" id="setting-search" placeholder="Filtrar configuracao..." value="${esc(settingSearch)}" />
        </div>
        <div class="pill-bar">
          ${pills
            .map(
              (p) =>
                `<button type="button" class="pill${graphicsSectionFilter === p ? ' active' : ''}" data-section-pill="${esc(p)}"><span>${esc(p)}</span></button>`,
            )
            .join('')}
        </div>
      </div>
    `
  }
  if (activeTab === 'console') {
    return `
      <div class="vice-toolbar">
        <div class="vice-toolbar-top">
          <div class="pill-bar">
            <button type="button" class="pill${logFilter === 'all' ? ' active' : ''}" data-log-filter="all"><span>Tudo (${logs.length})</span></button>
            <button type="button" class="pill${logFilter === 'game' ? ' active' : ''}" data-log-filter="game"><span>Jogo</span></button>
            <button type="button" class="pill${logFilter === 'shaders' ? ' active' : ''}" data-log-filter="shaders"><span>Shaders</span></button>
          </div>
          <div style="display:flex;gap:8px">
            <button type="button" class="vice-btn vice-btn-sm" data-action="open-logs">Pasta de Logs</button>
            <button type="button" class="vice-btn vice-btn-sm" data-action="clear-logs">Limpar</button>
          </div>
        </div>
      </div>
    `
  }
  return ''
}

function renderActiveBody(): string {
  inspectorItems = []
  inspectorById = new Map<string, InspectorItem>()
  let body = ''
  switch (activeTab) {
    case 'home':
      body = renderHomeTab()
      break
    case 'video':
      body = renderVideoTab()
      break
    case 'graphics':
      body = renderGraphicsTab()
      break
    case 'performance':
      body = renderPerformanceTab()
      break
    case 'controls':
      body = renderControlsTab()
      break
    case 'runtimes':
      body = renderRuntimesTab()
      break
    case 'console':
      body = renderConsoleTab()
      break
  }
  finalizeInspectorTotals()
  return body
}

function buildInspectorHtml(item: InspectorItem | undefined): string {
  const missingCount = packages.filter((p) => p.status === 'Missing').length
  const title = item?.title ?? TABS.find((t) => t.id === activeTab)!.label
  const desc =
    item?.description ??
    'Passe o mouse ou clique em qualquer opcao a esquerda para visualizar detalhes e ajustar parametros.'

  const extraBlocks =
    activeTab === 'home'
      ? `
      <div class="inspector-cards">
        <div class="inspector-block">
          <div class="inspector-block-title">Hardware Detectado</div>
          <div class="inspector-block-main">${esc(hardware?.gpu ?? 'Detectando GPU...')}</div>
          <div class="inspector-block-sub">VRAM: ${esc(formatVram(hardware?.vramBytes ?? null))} | ${hardware?.logicalCores ?? 0} nucleos | ${esc(hardware?.os ?? 'Windows')}</div>
        </div>
        <div class="inspector-block">
          <div class="inspector-block-title">Runtimes Externos</div>
          <div class="inspector-block-main">${packages.length - missingCount} de ${packages.length} verificados</div>
          <div class="inspector-actions" style="margin-top:8px">
            <button type="button" class="vice-btn vice-btn-sm" data-goto="runtimes">Abrir Aba Runtimes</button>
          </div>
        </div>
      </div>
    `
      : activeTab === 'console'
        ? `
      <div class="inspector-cards">
        <div class="inspector-block">
          <div class="inspector-block-title">Status do Processo</div>
          <div class="inspector-block-main">${esc(processStatus?.active ? processStatus.message : 'Ocioso / Pronto')}</div>
          ${
            processStatus?.done != null && processStatus.total && processStatus.total > 0
              ? `<div class="progress-track"><div class="progress-fill" style="width:${Math.min(100, Math.round((processStatus.done / processStatus.total) * 100))}%"></div></div>`
              : ''
          }
        </div>
      </div>
    `
        : ''

  return `
    <div class="inspector-title">${esc(title)}</div>
    <div class="inspector-rule"></div>
    <div class="inspector-desc">${esc(desc)}</div>
    ${
      item?.meta && item.meta.length > 0
        ? `
      <div class="inspector-meta">
        ${item.meta
          .map(
            (m) => `
          <div class="inspector-meta-row">
            <span class="inspector-meta-label">${esc(m.label)}</span>
            <span class="inspector-meta-val">${esc(m.value)}</span>
          </div>
        `,
          )
          .join('')}
      </div>
    `
        : ''
    }
    ${
      item?.resetSettingKey || item?.resetLaunchField
        ? `
      <div class="inspector-actions">
        <button type="button" class="vice-btn vice-btn-sm" data-action="reset-focused">Restaurar Este Item</button>
      </div>
    `
        : ''
    }
    ${extraBlocks}
  `
}

function renderFooter(): string {
  const item = focusedId ? inspectorById.get(focusedId) : inspectorItems[0]
  const counterText = item ? `${item.index} / ${item.total}` : '0 / 0'
  const canResetFocused = Boolean(item?.resetSettingKey || item?.resetLaunchField)
  const isBusy = Boolean(processStatus?.active)
  const gpuShort = hardware?.gpu ?? 'GPU'
  const vramShort = hardware ? formatVram(hardware.vramBytes) : '--'

  return `
    <footer class="vice-footer">
      <div class="vice-footer-left">
        <span class="vice-counter" id="vice-counter">${esc(counterText)}</span>
        <span class="vice-hw-hint">${esc(gpuShort)} | VRAM ${esc(vramShort)}</span>
      </div>
      <div class="vice-footer-right">
        <button type="button" class="footer-hint-btn" id="footer-reset-item" data-action="reset-focused"${canResetFocused ? '' : ' disabled'}>
          <span>Restaurar Item</span>
          <span class="footer-key-badge">X</span>
        </button>
        ${
          activeTab === 'controls'
            ? `<button type="button" class="footer-hint-btn" data-action="reset-bindings">
                 <span>Restaurar MiniXS</span>
                 <span class="footer-key-badge">Y</span>
               </button>`
            : `<button type="button" class="footer-hint-btn" data-action="reset-all-settings">
                 <span>Restaurar Tudo</span>
                 <span class="footer-key-badge">Y</span>
               </button>`
        }
        ${
          isBusy
            ? `<button type="button" class="footer-hint-btn accent" data-action="stop-process">
                 <span>Parar Processo</span>
                 <span class="footer-key-badge">P</span>
               </button>`
            : `<button type="button" class="footer-hint-btn" data-action="start-shaders">
                 <span>Preparar Shaders</span>
                 <span class="footer-key-badge">S</span>
               </button>
               <button type="button" class="footer-hint-btn accent" data-action="start-play">
                 <span>Iniciar Jogo</span>
                 <span class="footer-key-badge">A</span>
               </button>`
        }
      </div>
    </footer>
  `
}

function setFocusedItem(id: string): void {
  if (!id || focusedId === id || !inspectorById.has(id)) return
  focusedId = id
  const item = inspectorById.get(id)!

  document.querySelectorAll<HTMLElement>('.vice-row.selected').forEach((el) => {
    el.classList.remove('selected')
  })
  const nextRow = Array.from(document.querySelectorAll<HTMLElement>('.vice-row[data-focus-id]')).find(
    (el) => el.dataset.focusId === id,
  )
  nextRow?.classList.add('selected')

  const counterEl = document.getElementById('vice-counter')
  if (counterEl) {
    counterEl.textContent = `${item.index} / ${item.total}`
  }

  const inspectorEl = document.getElementById('vice-inspector')
  if (inspectorEl) {
    inspectorEl.innerHTML = buildInspectorHtml(item)
    wireDynamicInspectorButtons()
  }

  const resetBtn = document.getElementById('footer-reset-item') as HTMLButtonElement | null
  if (resetBtn) {
    resetBtn.disabled = !(item.resetSettingKey || item.resetLaunchField)
  }
}

function render(): void {
  const prevScroll = document.getElementById('vice-list-scroll')
  if (prevScroll) {
    tabScrollTop[activeTab] = prevScroll.scrollTop
  }

  const bodyHtml = renderActiveBody()
  const activeItem = focusedId ? inspectorById.get(focusedId) : inspectorItems[0]

  appRoot.innerHTML = `
    ${renderPalmBackdrop()}
    <div class="shell">
      ${renderTitleStrip()}
      ${renderHeader()}
      <div class="vice-workspace">
        <section class="vice-left-col">
          ${renderLeftToolbar()}
          <div class="${activeTab === 'console' ? '' : 'vice-list'}" id="vice-list-scroll" style="${activeTab === 'console' ? 'flex:1;min-height:0;display:flex;flex-direction:column;' : ''}">
            ${bodyHtml}
          </div>
        </section>
        <aside class="vice-right-col">
          <div class="vice-inspector" id="vice-inspector">
            ${buildInspectorHtml(activeItem)}
          </div>
        </aside>
      </div>
      ${renderFooter()}
    </div>
  `
  wireHandlers()

  if (activeTab === 'console') {
    const box = document.getElementById('console-scroll')
    if (box) box.scrollTop = box.scrollHeight
  } else {
    const scrollBox = document.getElementById('vice-list-scroll')
    const saved = tabScrollTop[activeTab]
    if (scrollBox && saved) {
      scrollBox.scrollTop = saved
    }
  }
  renderToast()
}

function mapKeyboardCode(ev: KeyboardEvent): string | null {
  if (ev.key === 'Escape') return null
  if (ev.key === ' ') return 'Space'
  if (ev.key === 'Control') return 'Ctrl'
  if (ev.key === 'Shift') return 'Shift'
  if (ev.key === 'Alt') return 'Alt'
  if (ev.key === 'Tab') return 'Tab'
  if (ev.key === 'Enter') return 'Enter'
  if (ev.key === 'Backspace') return 'Backspace'
  if (ev.key === 'CapsLock') return 'CapsLock'
  if (ev.key === 'ArrowUp') return 'Up'
  if (ev.key === 'ArrowDown') return 'Down'
  if (ev.key === 'ArrowLeft') return 'Left'
  if (ev.key === 'ArrowRight') return 'Right'
  if (/^F([1-9]|1[0-2])$/i.test(ev.key)) return ev.key.toUpperCase()
  if (/^[a-z0-9]$/i.test(ev.key)) return ev.key.toUpperCase()
  return ev.key.length === 1 ? ev.key.toUpperCase() : null
}

function addCapturedKey(keyName: string): void {
  if (!captureAction || !bindingsPayload) return
  const action = captureAction
  captureAction = null
  const list = bindingsPayload.bindings.keys[action] ?? []
  if (!list.includes(keyName)) {
    bindingsPayload.bindings.keys[action] = [...list, keyName]
    scheduleBindingsSave()
  }
  render()
}

function stepTab(dir: number): void {
  const idx = TABS.findIndex((t) => t.id === activeTab)
  const nextIdx = (idx + dir + TABS.length) % TABS.length
  activeTab = TABS[nextIdx].id
  captureAction = null
  focusedId = null
  render()
}

function installGlobalCaptureListeners(): void {
  window.addEventListener(
    'keydown',
    (ev) => {
      if (captureAction) {
        ev.preventDefault()
        ev.stopPropagation()
        if (ev.key === 'Escape') {
          captureAction = null
          render()
          return
        }
        const mapped = mapKeyboardCode(ev)
        if (mapped) addCapturedKey(mapped)
        return
      }

      const target = ev.target as HTMLElement | null
      const inInput =
        target && (target.tagName === 'INPUT' || target.tagName === 'SELECT' || target.tagName === 'TEXTAREA')
      if (!inInput && ev.altKey && (ev.key === 'ArrowLeft' || ev.key === 'ArrowRight')) {
        ev.preventDefault()
        stepTab(ev.key === 'ArrowRight' ? 1 : -1)
      }
    },
    true,
  )

  window.addEventListener(
    'mousedown',
    (ev) => {
      if (!captureAction) return
      const target = ev.target as HTMLElement | null
      if (target?.dataset.captureKey === captureAction) return
      ev.preventDefault()
      ev.stopPropagation()
      const mouseMap: Record<number, string> = {
        0: 'Mouse1',
        1: 'Mouse3',
        2: 'Mouse2',
        3: 'Mouse4',
        4: 'Mouse5',
      }
      const mapped = mouseMap[ev.button]
      if (mapped) addCapturedKey(mapped)
    },
    true,
  )
}

async function applyPerformancePreset(id: '4gb' | 'balanced' | 'quality' | 'reset'): Promise<void> {
  if (!config) return
  const preset = PERFORMANCE_PRESETS.find((p) => p.id === id)
  if (!preset) return

  if (id === 'reset') {
    const cleanBatch: Values = {}
    for (const key of Object.keys(settingsValues)) {
      cleanBatch[key] = 'default'
    }
    config.launch = { ...config.launch, ...preset.launchPatch }
    enqueueConfigSave(preset.title)
    if (Object.keys(cleanBatch).length > 0 && config.paths.dataDir) {
      try {
        settingsValues = await invoke<Values>('save_settings', {
          dataDir: config.paths.dataDir,
          changes: cleanBatch,
        })
      } catch (error) {
        showToast(`Erro ao restaurar padroes: ${String(error)}`, true)
        return
      }
    }
    showToast('Configuracoes graficas restauradas ao padrao.')
    render()
    return
  }

  config.launch = { ...config.launch, ...preset.launchPatch }
  enqueueConfigSave(preset.title)

  if (config.paths.dataDir) {
    try {
      settingsValues = await invoke<Values>('save_settings', {
        dataDir: config.paths.dataDir,
        changes: preset.settingsPatch,
      })
    } catch (error) {
      showToast(`Erro ao aplicar preset em settings.ini: ${String(error)}`, true)
      return
    }
  }
  showToast(`Perfil "${preset.title}" aplicado com sucesso.`)
  render()
}

async function resetFocusedItem(): Promise<void> {
  if (!config || !focusedId) return
  const item = inspectorById.get(focusedId)
  if (!item) return

  if (item.resetSettingKey) {
    queueSettingWrite(item.resetSettingKey, 'default')
    showToast(`"${item.title}" restaurado para o padrao.`)
    render()
    return
  }

  if (item.resetLaunchField && boot) {
    const defLaunch = boot.defaultLaunch
    switch (item.resetLaunchField) {
      case 'resolution':
        config.launch.resolution = defLaunch.resolution
        break
      case 'dlssPreset':
        config.launch.dlssPreset = defLaunch.dlssPreset
        break
      case 'dlssInt8':
        config.launch.dlssInt8 = defLaunch.dlssInt8
        break
      case 'vsync':
        config.launch.vsync = defLaunch.vsync
        break
      case 'allowTearing':
        config.launch.allowTearing = defLaunch.allowTearing
        break
      case 'ultrawide':
        config.launch.ultrawide = defLaunch.ultrawide
        break
      case 'console':
        config.launch.console = defLaunch.console
        break
      case 'rt':
        config.launch.rt = defLaunch.rt
        break
      case 'streamBudget':
        config.launch.streamBudget = defLaunch.streamBudget
        break
      case 'cardBudget':
        config.launch.cardBudget = defLaunch.cardBudget
        break
      case 'keptMipsMb':
        config.launch.keptMipsMb = defLaunch.keptMipsMb
        break
      case 'subrenderWorkers':
        config.launch.subrenderWorkers = defLaunch.subrenderWorkers
        break
      case 'perfOverlay':
        config.launch.perfOverlay = defLaunch.perfOverlay
        break
      case 'skipIntro':
        config.launch.skipIntro = defLaunch.skipIntro
        break
      case 'autoMinimize':
        config.launch.autoMinimize = defLaunch.autoMinimize
        break
      case 'asyncCompute':
        config.launch.asyncCompute = defLaunch.asyncCompute
        break
      case 'lazyPipelines':
        config.launch.lazyPipelines = defLaunch.lazyPipelines
        break
      case 'useMfgUnlocker':
        config.launch.useMfgUnlocker = defLaunch.useMfgUnlocker
        break
      case 'submitAhead':
        config.launch.submitAhead = defLaunch.submitAhead
        break
      case 'thinPcores':
        config.launch.thinPcores = defLaunch.thinPcores
        break
      case 'fastEarlySend':
        config.launch.fastEarlySend = defLaunch.fastEarlySend
        break
      case 'compactTexBlocks':
        config.launch.compactTexBlocks = defLaunch.compactTexBlocks
        break
      case 'quietHitchLog':
        config.launch.quietHitchLog = defLaunch.quietHitchLog
        break
      case 'placeableOnPc':
        config.launch.placeableOnPc = defLaunch.placeableOnPc
        break
    }
    enqueueConfigSave(item.title)
    showToast(`"${item.title}" restaurado para o padrao.`)
    render()
  }
}

async function runProcess(kind: ProcessKind): Promise<void> {
  if (!config) return
  await flushPendingSettings()
  try {
    await invoke<void>('start_process', { config, kind, changes: {} })
    if (kind === 'play' && config.launch.autoMinimize) {
      await getCurrentWindow().minimize()
    }
  } catch (error) {
    showToast(`Falha ao iniciar: ${String(error)}`, true)
  }
}

async function handleAction(act: string | undefined): Promise<void> {
  if (!act) return
  if (act === 'start-play') await runProcess('play')
  else if (act === 'start-shaders') await runProcess('shaders')
  else if (act === 'stop-process') {
    try {
      await invoke<void>('stop_process')
    } catch (error) {
      showToast(String(error), true)
    }
  } else if (act === 'refresh-runtimes') {
    await refreshRuntimes()
    render()
  } else if (act === 'open-logs') {
    try {
      await invoke<void>('open_logs')
    } catch (error) {
      showToast(String(error), true)
    }
  } else if (act === 'clear-logs') {
    logs = []
    render()
  } else if (act === 'reset-focused') {
    await resetFocusedItem()
  } else if (act === 'reset-all-settings') {
    await applyPerformancePreset('reset')
  } else if (act === 'reset-bindings' && config) {
    try {
      bindingsPayload = await invoke<BindingsPayload>('reset_bindings', {
        bindingsPath: config.paths.bindings,
        gameDir: config.paths.gameDir,
      })
      showToast('Controles restaurados para o padrao MiniXS.')
      render()
    } catch (error) {
      showToast(String(error), true)
    }
  }
}

function wireDynamicInspectorButtons(): void {
  const inspectorEl = document.getElementById('vice-inspector')
  if (!inspectorEl) return
  inspectorEl.querySelectorAll<HTMLButtonElement>('[data-goto]').forEach((btn) => {
    btn.onclick = () => {
      activeTab = (btn.dataset.goto as TabId) ?? 'home'
      focusedId = null
      render()
    }
  })
  inspectorEl.querySelectorAll<HTMLButtonElement>('[data-action]').forEach((btn) => {
    btn.onclick = () => {
      void handleAction(btn.dataset.action)
    }
  })
}

function applyCycleStep(sel: HTMLSelectElement, dir: number): void {
  const opts = Array.from(sel.options)
  if (opts.length === 0) return
  const nextIdx = (sel.selectedIndex + dir + opts.length) % opts.length
  sel.selectedIndex = nextIdx
  sel.dispatchEvent(new Event('change'))
}

function wireHandlers(): void {
  const win = getCurrentWindow()
  document.querySelectorAll<HTMLButtonElement>('[data-win]').forEach((btn) => {
    btn.onclick = () => {
      const action = btn.dataset.win
      if (action === 'min') void win.minimize()
      else if (action === 'max') void win.toggleMaximize()
      else if (action === 'close') void win.close()
    }
  })

  document.querySelectorAll<HTMLButtonElement>('[data-tab]').forEach((btn) => {
    btn.onclick = () => {
      activeTab = (btn.dataset.tab as TabId) ?? 'home'
      captureAction = null
      focusedId = null
      render()
    }
  })

  document.querySelectorAll<HTMLButtonElement>('[data-tab-step]').forEach((btn) => {
    btn.onclick = () => {
      stepTab(Number(btn.dataset.tabStep) || 1)
    }
  })

  document.querySelectorAll<HTMLButtonElement>('[data-goto]').forEach((btn) => {
    btn.onclick = () => {
      activeTab = (btn.dataset.goto as TabId) ?? 'home'
      focusedId = null
      render()
    }
  })

  document.querySelectorAll<HTMLElement>('.vice-row[data-focus-id]').forEach((row) => {
    const id = row.dataset.focusId!
    row.onmouseenter = () => setFocusedItem(id)
    row.onclick = () => setFocusedItem(id)
  })

  document.querySelectorAll<HTMLElement>('[data-row-focus]').forEach((el) => {
    el.onfocus = () => {
      if (el.dataset.rowFocus) setFocusedItem(el.dataset.rowFocus)
    }
  })

  const searchInput = document.getElementById('setting-search') as HTMLInputElement | null
  if (searchInput) {
    searchInput.oninput = () => {
      const pos = searchInput.selectionStart ?? searchInput.value.length
      settingSearch = searchInput.value
      focusedId = null
      render()
      const ref = document.getElementById('setting-search') as HTMLInputElement | null
      ref?.focus()
      ref?.setSelectionRange(pos, pos)
    }
  }

  document.querySelectorAll<HTMLButtonElement>('[data-section-pill]').forEach((btn) => {
    btn.onclick = () => {
      graphicsSectionFilter = btn.dataset.sectionPill ?? 'Todas'
      focusedId = null
      render()
    }
  })

  document.querySelectorAll<HTMLButtonElement>('[data-pick]').forEach((btn) => {
    btn.onclick = async () => {
      if (!config) return
      const key = btn.dataset.pick as keyof Paths
      const isFile = btn.dataset.pickFile === '1'
      const picked = await open({
        directory: !isFile,
        multiple: false,
        title: `Selecionar ${key}`,
      })
      if (typeof picked === 'string' && picked) {
        config.paths[key] = picked
        await refreshPathsValidation()
        if (key === 'dataDir') await refreshSettings()
        if (key === 'bindings' || key === 'gameDir') await refreshBindings()
        if (key === 'larpExe') await refreshRuntimes()
        enqueueConfigSave('caminhos')
        render()
      }
    }
  })

  document.querySelectorAll<HTMLButtonElement>('[data-clear-path]').forEach((btn) => {
    btn.onclick = async (ev) => {
      ev.stopPropagation()
      if (!config) return
      const key = btn.dataset.clearPath as keyof Paths
      config.paths[key] = ''
      await refreshPathsValidation()
      if (key === 'bindings') await refreshBindings()
      enqueueConfigSave('caminhos')
      showToast('Caminho restaurado para deteccao automatica.')
      render()
    }
  })

  document.querySelectorAll<HTMLButtonElement>('[data-action]').forEach((btn) => {
    btn.onclick = () => {
      void handleAction(btn.dataset.action)
    }
  })

  document.querySelectorAll<HTMLButtonElement>('[data-cycle-dir]').forEach((btn) => {
    btn.onclick = (ev) => {
      ev.stopPropagation()
      const wrap = btn.closest('.vice-cycle')
      const sel = wrap?.querySelector<HTMLSelectElement>('select.vice-cycle-select')
      if (sel) applyCycleStep(sel, Number(btn.dataset.cycleDir) || 1)
    }
  })

  document.querySelectorAll<HTMLSelectElement>('[data-setting]').forEach((sel) => {
    sel.onchange = () => {
      const key = sel.dataset.setting!
      const isLaunch = sel.dataset.launch === '1'
      if (isLaunch && key === 'resolution' && config) {
        config.launch.resolution = sel.value
        enqueueConfigSave('resolucao')
        render()
      } else {
        queueSettingWrite(key, sel.value)
        render()
      }
    }
  })

  document.querySelectorAll<HTMLButtonElement>('[data-setting-toggle]').forEach((btn) => {
    btn.onclick = (ev) => {
      ev.stopPropagation()
      const key = btn.dataset.settingToggle!
      const onVal = btn.dataset.onVal!
      const offVal = btn.dataset.offVal!
      const cur = settingsValues[key] ?? 'default'
      let nextVal = onVal
      if (cur === onVal) {
        nextVal = offVal
      } else if (cur === offVal) {
        nextVal = onVal
      } else {
        const def = boot?.definitions.find((d) => d.key === key)
        nextVal = inferDefaultBoolState(def?.defaultDetail ?? null) ? offVal : onVal
      }
      queueSettingWrite(key, nextVal)
      render()
    }
  })

  document.querySelectorAll<HTMLInputElement>('[data-setting-slider]').forEach((inp) => {
    inp.oninput = () => {
      const key = inp.dataset.settingSlider!
      const def = boot?.definitions.find((d) => d.key === key)
      if (!def) return
      const idx = Math.max(0, Math.min(def.choices.length - 1, Number(inp.value)))
      const val = def.choices[idx]
      const span = Math.max(1, def.choices.length - 1)
      inp.style.setProperty('--pct', `${((idx / span) * 100).toFixed(1)}%`)
      const readout = inp.parentElement?.querySelector('.vice-slider-val')
      if (readout) readout.textContent = formatChoiceLabel(val)
    }
    inp.onchange = () => {
      const key = inp.dataset.settingSlider!
      const def = boot?.definitions.find((d) => d.key === key)
      if (!def) return
      const idx = Math.max(0, Math.min(def.choices.length - 1, Number(inp.value)))
      queueSettingWrite(key, def.choices[idx])
      render()
    }
  })

  document.querySelectorAll<HTMLSelectElement>('[data-launch-field]').forEach((sel) => {
    sel.onchange = () => {
      if (!config) return
      const field = sel.dataset.launchField as 'console' | 'rt' | 'dlssPreset' | 'dlssInt8'
      config.launch[field] = sel.value
      enqueueConfigSave(field)
      render()
    }
  })

  document.querySelectorAll<HTMLButtonElement>('[data-launch-bool]').forEach((btn) => {
    btn.onclick = (ev) => {
      ev.stopPropagation()
      if (!config) return
      const field = btn.dataset.launchBool as
        | 'vsync'
        | 'allowTearing'
        | 'ultrawide'
        | 'perfOverlay'
        | 'skipIntro'
        | 'autoMinimize'
        | 'asyncCompute'
        | 'lazyPipelines'
        | 'useMfgUnlocker'
        | 'submitAhead'
        | 'thinPcores'
        | 'fastEarlySend'
        | 'compactTexBlocks'
        | 'quietHitchLog'
        | 'placeableOnPc'
      config.launch[field] = !config.launch[field]
      enqueueConfigSave(field)
      render()
    }
  })

  document.querySelectorAll<HTMLInputElement>('[data-launch-slider]').forEach((inp) => {
    inp.oninput = () => {
      const val = Number(inp.value)
      inp.style.setProperty('--pct', `${(((val - 5) / 3) * 100).toFixed(1)}%`)
      const readout = inp.parentElement?.querySelector('.vice-slider-val')
      if (readout) readout.textContent = `${val} workers`
    }
    inp.onchange = () => {
      if (!config) return
      const field = inp.dataset.launchSlider as 'subrenderWorkers'
      config.launch[field] = Number(inp.value)
      enqueueConfigSave(field)
      render()
    }
  })

  document.querySelectorAll<HTMLInputElement>('[data-launch-num]').forEach((inp) => {
    inp.onchange = () => {
      if (!config) return
      const field = inp.dataset.launchNum as 'streamBudget' | 'cardBudget' | 'keptMipsMb'
      const trimmed = inp.value.trim()
      config.launch[field] = trimmed === '' ? null : Number(trimmed)
      enqueueConfigSave(field)
      render()
    }
  })

  document.querySelectorAll<HTMLButtonElement>('[data-preset]').forEach((btn) => {
    btn.onclick = (ev) => {
      ev.stopPropagation()
      const id = btn.dataset.preset as '4gb' | 'balanced' | 'quality' | 'reset'
      void applyPerformancePreset(id)
    }
  })

  document.querySelectorAll<HTMLButtonElement>('[data-bind-bool]').forEach((btn) => {
    btn.onclick = (ev) => {
      ev.stopPropagation()
      if (!bindingsPayload) return
      const field = btn.dataset.bindBool as
        | 'nativeAim'
        | 'invertY'
        | 'menuMouse'
        | 'keyboardDriving'
        | 'nativeActions'
      bindingsPayload.bindings[field] = !bindingsPayload.bindings[field]
      scheduleBindingsSave()
      render()
    }
  })

  document.querySelectorAll<HTMLSelectElement>('[data-bind-str]').forEach((sel) => {
    sel.onchange = () => {
      if (!bindingsPayload) return
      const field = sel.dataset.bindStr as 'vehicleAutoCenter' | 'prompts' | 'sprintMode'
      if (field === 'vehicleAutoCenter') {
        bindingsPayload.bindings.vehicleAutoCenter = sel.value as AutoCenterMode
      } else if (field === 'prompts') {
        bindingsPayload.bindings.prompts = sel.value as PromptStyle
      } else {
        bindingsPayload.bindings.sprintMode = sel.value as SprintMode
      }
      scheduleBindingsSave()
      render()
    }
  })

  document.querySelectorAll<HTMLInputElement>('[data-bind-slider]').forEach((inp) => {
    inp.oninput = () => {
      const val = Number(inp.value)
      inp.style.setProperty('--pct', `${(((val - 0.0001) / (0.01 - 0.0001)) * 100).toFixed(1)}%`)
      const readout = inp.parentElement?.querySelector('.vice-slider-val')
      if (readout) readout.textContent = val.toFixed(4)
    }
    inp.onchange = () => {
      if (!bindingsPayload) return
      const val = Number(inp.value)
      if (!Number.isNaN(val) && val > 0) {
        const field = inp.dataset.bindSlider as keyof Pick<Bindings, 'aimSensitivity'>
        bindingsPayload.bindings[field] = Number(val.toFixed(4))
        scheduleBindingsSave()
        render()
      }
    }
  })

  document.querySelectorAll<HTMLButtonElement>('[data-capture-key]').forEach((btn) => {
    btn.onclick = (ev) => {
      ev.stopPropagation()
      const act = btn.dataset.captureKey!
      captureAction = captureAction === act ? null : act
      render()
    }
  })

  document.querySelectorAll<HTMLButtonElement>('[data-remove-key]').forEach((btn) => {
    btn.onclick = (ev) => {
      ev.stopPropagation()
      if (!bindingsPayload) return
      const act = btn.dataset.removeKey!
      const idx = Number(btn.dataset.keyIdx)
      const cur = bindingsPayload.bindings.keys[act] ?? []
      bindingsPayload.bindings.keys[act] = cur.filter((_, i) => i !== idx)
      scheduleBindingsSave()
      render()
    }
  })

  document.querySelectorAll<HTMLButtonElement>('[data-install-runtime]').forEach((btn) => {
    btn.onclick = async (ev) => {
      ev.stopPropagation()
      if (!config?.paths.larpExe) {
        showToast('Selecione o executavel do motor na aba Inicio primeiro.', true)
        return
      }
      const target = btn.dataset.installRuntime!
      installingRuntime = true
      runtimeProgress = { id: target, message: 'Iniciando download...', bytes: 0, total: null }
      render()
      try {
        packages = await invoke<Package[]>('install_runtimes', {
          larpExe: config.paths.larpExe,
          id: target === 'all' ? null : target,
        })
        showToast('Runtimes instalados e verificados com sucesso.')
      } catch (error) {
        showToast(`Falha no download de runtimes: ${String(error)}`, true)
      } finally {
        installingRuntime = false
        runtimeProgress = null
        render()
      }
    }
  })

  document.querySelectorAll<HTMLButtonElement>('[data-import-runtime]').forEach((btn) => {
    btn.onclick = async (ev) => {
      ev.stopPropagation()
      if (!config?.paths.larpExe) {
        showToast('Selecione o executavel do motor na aba Inicio primeiro.', true)
        return
      }
      const id = btn.dataset.importRuntime!
      const files = await open({ multiple: true, title: `Importar arquivos para ${id}` })
      const picked = Array.isArray(files) ? files : typeof files === 'string' ? [files] : []
      if (picked.length === 0) return
      installingRuntime = true
      render()
      try {
        packages = await invoke<Package[]>('import_runtime', {
          larpExe: config.paths.larpExe,
          id,
          files: picked,
        })
        showToast('Arquivos importados e verificados.')
      } catch (error) {
        showToast(`Erro na importacao: ${String(error)}`, true)
      } finally {
        installingRuntime = false
        render()
      }
    }
  })

  document.querySelectorAll<HTMLButtonElement>('[data-log-filter]').forEach((btn) => {
    btn.onclick = () => {
      logFilter = (btn.dataset.logFilter as LogFilter) ?? 'all'
      render()
    }
  })
}

async function init(): Promise<void> {
  installGlobalCaptureListeners()
  boot = await invoke<Bootstrap>('bootstrap')
  config = boot.config
  if (boot.notice) {
    pushLog('launcher', boot.notice)
  }

  await Promise.all([
    listen<ProcessStatus>('process-status', ({ payload }) => {
      processStatus = payload
      if (payload.message) pushLog('launcher', payload.message)
      render()
    }),
    listen<{ source: string; text: string }[]>('process-log', ({ payload }) => {
      for (const item of payload) {
        pushLog(item.source, item.text)
      }
    }),
    listen<RuntimeProgress>('runtime-progress', ({ payload }) => {
      runtimeProgress = payload
      if (activeTab === 'runtimes') render()
    }),
  ])

  const [hw] = await Promise.all([
    invoke<Hardware>('hardware_info').catch(() => null),
    refreshPathsValidation(),
    refreshSettings(),
    refreshBindings(),
    refreshRuntimes(),
  ])
  hardware = hw
  render()
}

void init()
