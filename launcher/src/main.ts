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

function renderTitlebar(): string {
  const version = boot?.appVersion ?? '0.6.1'
  return `
    <header class="titlebar">
      <div class="titlebar-brand">
        <div class="brand-mark">A</div>
        <span class="brand-title">APEX LAUNCHER</span>
        <span class="brand-version">v${esc(version)}</span>
      </div>
      <div class="titlebar-actions">
        <button class="win-btn" data-win="min" title="Minimizar" aria-label="Minimizar">
          <svg width="12" height="12" viewBox="0 0 12 12"><rect x="2" y="5.5" width="8" height="1.2" fill="currentColor"/></svg>
        </button>
        <button class="win-btn" data-win="max" title="Maximizar" aria-label="Maximizar">
          <svg width="12" height="12" viewBox="0 0 12 12"><rect x="2.2" y="2.2" width="7.6" height="7.6" fill="none" stroke="currentColor" stroke-width="1.2"/></svg>
        </button>
        <button class="win-btn close" data-win="close" title="Fechar" aria-label="Fechar">
          <svg width="12" height="12" viewBox="0 0 12 12"><path d="M2.5 2.5L9.5 9.5M9.5 2.5L2.5 9.5" stroke="currentColor" stroke-width="1.3"/></svg>
        </button>
      </div>
    </header>
  `
}

function renderSidebar(): string {
  const gpuName = hardware?.gpu ?? 'Detectando GPU...'
  const vramLabel = hardware ? formatVram(hardware.vramBytes) : '--'
  const missingRuntimes = packages.filter((p) => p.status === 'Missing').length
  const customSettingsCount = Object.keys(settingsValues).length

  return `
    <aside class="sidebar">
      <nav class="nav-list">
        ${TABS.map((t) => {
          let badge = ''
          if (t.id === 'runtimes' && packages.length > 0) {
            badge = missingRuntimes > 0 ? `${missingRuntimes} pend.` : 'OK'
          } else if (t.id === 'graphics' && customSettingsCount > 0) {
            badge = `${customSettingsCount}`
          } else if (t.id === 'console' && logs.length > 0) {
            badge = `${logs.length}`
          }
          return `
            <button class="nav-btn${activeTab === t.id ? ' active' : ''}" data-tab="${t.id}">
              <span>${esc(t.label)}</span>
              ${badge ? `<span class="nav-badge">${esc(badge)}</span>` : ''}
            </button>
          `
        }).join('')}
      </nav>
      <div class="sidebar-footer">
        <div class="hw-mini">
          <div class="hw-mini-label">Placa de Video</div>
          <div class="hw-mini-value" title="${esc(gpuName)}">${esc(gpuName)}</div>
          <div class="hw-mini-sub">VRAM: ${esc(vramLabel)} | ${hardware?.logicalCores ?? '--'} threads</div>
        </div>
      </div>
    </aside>
  `
}

function renderHomeTab(): string {
  if (!config) return ''
  const isBusy = Boolean(processStatus?.active)
  const missingCount = packages.filter((p) => p.status === 'Missing').length
  const pathMeta: { key: keyof Paths; title: string; isFile: boolean }[] = [
    { key: 'gameDir', title: 'Pasta do Jogo (game_scarlett_master.exe)', isFile: false },
    { key: 'larpExe', title: 'Executavel do Motor (apex-core.exe / vodka.exe)', isFile: true },
    { key: 'dataDir', title: 'Pasta de Dados e Saves', isFile: false },
    { key: 'cacheDir', title: 'Cache de Shaders e Pipelines', isFile: false },
    { key: 'bindings', title: 'Arquivo bindings.ini (Opcional)', isFile: true },
    { key: 'shaderReplace', title: 'Pasta shader-replace (Opcional)', isFile: false },
  ]

  const progressPct =
    processStatus?.done != null && processStatus.total && processStatus.total > 0
      ? Math.min(100, Math.round((processStatus.done / processStatus.total) * 100))
      : null

  return `
    <div class="hero-card">
      <div>
        <div class="card-title" style="font-size:16px">Pronto para Iniciar</div>
        <div class="card-desc">
          ${
            processStatus?.active
              ? esc(processStatus.message)
              : missingCount > 0
                ? `${missingCount} runtime(s) pendente(s) na aba Runtimes. Baixe antes de jogar.`
                : `Perfil: ${config.launch.console === 'series-s' ? 'Xbox Series S' : 'Xbox Series X'} | Resolucao: ${esc(config.launch.resolution)} | RT: ${config.launch.rt === 'off' ? 'Desligado' : 'Hardware'}`
          }
        </div>
        ${
          progressPct !== null
            ? `<div class="progress-track"><div class="progress-fill" style="width:${progressPct}%"></div></div>`
            : ''
        }
      </div>
      <div class="hero-actions">
        ${
          isBusy
            ? `<button class="btn btn-danger btn-lg" data-action="stop-process">Parar Processo</button>`
            : `<button class="btn btn-lg" data-action="start-shaders">Preparar Shaders</button>
               <button class="btn btn-primary btn-lg" data-action="start-play">Iniciar Jogo</button>`
        }
      </div>
    </div>

    <div class="grid-3">
      <div class="card">
        <div class="card-title">Hardware Detectado</div>
        <div class="card-desc">${esc(hardware?.gpu ?? 'GPU nao identificada')}</div>
        <div class="card-desc" style="margin-top:4px">VRAM: ${esc(formatVram(hardware?.vramBytes ?? null))}</div>
      </div>
      <div class="card">
        <div class="card-title">Sistema</div>
        <div class="card-desc">${esc(hardware?.os ?? 'Windows')}</div>
        <div class="card-desc" style="margin-top:4px">${hardware?.logicalCores ?? 0} nucleos logicos</div>
      </div>
      <div class="card">
        <div class="card-title">Runtimes Externos</div>
        <div class="card-desc">${packages.length - missingCount} de ${packages.length} verificados</div>
        <div style="margin-top:8px">
          <button class="btn btn-sm" data-goto="runtimes">Gerenciar Runtimes</button>
        </div>
      </div>
    </div>

    <div class="setting-group">
      <div class="section-heading">Diretorios e Executaveis</div>
      ${pathMeta
        .map((item) => {
          const st = pathStates[item.key]
          const dotClass =
            st?.state === 'ok'
              ? 'dot-ok'
              : st?.state === 'optional'
                ? 'dot-warn'
                : 'dot-bad'
          return `
            <div class="path-row">
              <div class="path-meta">
                <div class="path-title">
                  <span class="status-dot ${dotClass}"></span>
                  <span>${esc(item.title)}</span>
                </div>
                <div class="path-value">${esc(config!.paths[item.key] || '(Nao definido)')}</div>
                ${st?.detail ? `<div class="path-detail">${esc(st.detail)}</div>` : ''}
              </div>
              <button class="btn btn-sm" data-pick="${item.key}" data-pick-file="${item.isFile ? '1' : '0'}">Selecionar</button>
            </div>
          `
        })
        .join('')}
    </div>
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
            return `
              <div class="setting-row">
                <div class="setting-info">
                  <div class="setting-label">
                    <span>${esc(label)}</span>
                    ${isChanged ? '<span class="setting-tag changed">Modificado</span>' : ''}
                    ${def.launchOnly ? '<span class="setting-tag">Requer Reiniciar</span>' : ''}
                  </div>
                  <div class="setting-desc">${esc(desc)}</div>
                </div>
                <div class="setting-control">
                  <select class="select-box" data-setting="${esc(def.key)}" data-launch="${def.launchOnly ? '1' : '0'}">
                    <option value="default"${cur === 'default' ? ' selected' : ''}>Padrao (${esc(def.defaultDetail ?? 'Motor')})</option>
                    ${def.choices
                      .map(
                        (ch) =>
                          `<option value="${esc(ch)}"${cur === ch ? ' selected' : ''}>${esc(formatChoiceLabel(ch))}</option>`,
                      )
                      .join('')}
                  </select>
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

function renderVideoTab(): string {
  if (!config) return ''
  const groups = getDefinitionsForTab('video')
  return `
    <div class="setting-group">
      <div class="section-heading">Opcoes de Lancamento de Video e DLSS</div>
      <div class="setting-row">
        <div class="setting-info">
          <div class="setting-label">Preset DLSS (Transformer / CNN)</div>
          <div class="setting-desc">Presets A-E usam modelo CNN leve (recomendado em RTX 20/30); J, K, L, M usam Transformer.</div>
        </div>
        <div class="setting-control">
          <select class="select-box" data-launch-field="dlssPreset">
            ${['default', 'E', 'D', 'C', 'B', 'A', 'M', 'L', 'K', 'J']
              .map(
                (v) =>
                  `<option value="${v}"${config!.launch.dlssPreset === v ? ' selected' : ''}>${v === 'default' ? 'Padrao' : `Preset ${v}`}</option>`,
              )
              .join('')}
          </select>
        </div>
      </div>
      <div class="setting-row">
        <div class="setting-info">
          <div class="setting-label">DLSS Quantizacao INT8</div>
          <div class="setting-desc">Reduz uso de VRAM e acelera inferencia em GPUs com nucleos Tensor compativeis.</div>
        </div>
        <div class="setting-control">
          <select class="select-box" data-launch-field="dlssInt8">
            ${[
              ['off', 'Desligado'],
              ['auto-precision', 'Auto (Precisao)'],
              ['auto-performance', 'Auto (Desempenho)'],
              ['m-int8', 'Preset M INT8'],
              ['m-perf', 'Preset M Desempenho'],
              ['l-int8', 'Preset L INT8'],
              ['l-perf', 'Preset L Desempenho'],
            ]
              .map(
                ([v, lbl]) =>
                  `<option value="${v}"${config!.launch.dlssInt8 === v ? ' selected' : ''}>${lbl}</option>`,
              )
              .join('')}
          </select>
        </div>
      </div>
      <div class="setting-row">
        <div class="setting-info">
          <div class="setting-label">V-Sync na Apresentacao DXGI</div>
          <div class="setting-desc">Sincroniza a fila de apresentacao do Windows junto com Allow Tearing opcional.</div>
        </div>
        <div class="setting-control">
          <select class="select-box" data-launch-bool="vsync">
            <option value="0"${!config.launch.vsync ? ' selected' : ''}>Desligado</option>
            <option value="1"${config.launch.vsync ? ' selected' : ''}>Ligado</option>
          </select>
        </div>
      </div>
      <div class="setting-row">
        <div class="setting-info">
          <div class="setting-label">Allow Tearing (Modo Baixa Latencia)</div>
          <div class="setting-desc">Permite apresentacao imediata sem espera de V-Blank quando V-Sync esta desligado.</div>
        </div>
        <div class="setting-control">
          <select class="select-box" data-launch-bool="allowTearing">
            <option value="1"${config.launch.allowTearing ? ' selected' : ''}>Ligado</option>
            <option value="0"${!config.launch.allowTearing ? ' selected' : ''}>Desligado</option>
          </select>
        </div>
      </div>
      <div class="setting-row">
        <div class="setting-info">
          <div class="setting-label">Patches Ultrawide (21:9 / 32:9)</div>
          <div class="setting-desc">Ativa proporcoes estendidas de camera, HUD e pools de renderizacao.</div>
        </div>
        <div class="setting-control">
          <select class="select-box" data-launch-bool="ultrawide">
            <option value="0"${!config.launch.ultrawide ? ' selected' : ''}>Desligado</option>
            <option value="1"${config.launch.ultrawide ? ' selected' : ''}>Ligado</option>
          </select>
        </div>
      </div>
    </div>
    ${renderSettingRows(groups)}
  `
}

function renderGraphicsTab(): string {
  const pills = ['Todas', ...SETTING_SECTIONS.graphics]
  const groups = getDefinitionsForTab('graphics')
  return `
    <div class="pill-bar">
      ${pills
        .map(
          (p) =>
            `<button class="pill${graphicsSectionFilter === p ? ' active' : ''}" data-section-pill="${esc(p)}">${esc(p)}</button>`,
        )
        .join('')}
    </div>
    ${renderSettingRows(groups)}
  `
}

function renderPerformanceTab(): string {
  if (!config) return ''
  const groups = getDefinitionsForTab('performance')
  return `
    <div class="setting-group">
      <div class="section-heading">Perfis Prontos (1 Clique)</div>
      <div class="grid-2">
        ${PERFORMANCE_PRESETS.map(
          (preset) => `
            <div class="preset-card">
              <div>
                <div class="card-title">${esc(preset.title)}</div>
                <div class="card-desc" style="color:#93c5fd;margin-bottom:4px">${esc(preset.subtitle)}</div>
                <div class="card-desc">${esc(preset.details)}</div>
              </div>
              <div>
                <button class="btn btn-primary btn-sm" data-preset="${preset.id}">Aplicar Perfil</button>
              </div>
            </div>
          `,
        ).join('')}
      </div>
    </div>

    <div class="setting-group">
      <div class="section-heading">Memoria, Console e Pipeline</div>
      <div class="setting-row">
        <div class="setting-info">
          <div class="setting-label">Perfil de Console</div>
          <div class="setting-desc">Series S reduz cargas de geometria/sombras (~3,9 GB base); Series X usa ativos completos.</div>
        </div>
        <div class="setting-control">
          <select class="select-box" data-launch-field="console">
            <option value="series-s"${config.launch.console === 'series-s' ? ' selected' : ''}>Xbox Series S (Mais Leve)</option>
            <option value="series-x"${config.launch.console === 'series-x' ? ' selected' : ''}>Xbox Series X (Completo)</option>
          </select>
        </div>
      </div>
      <div class="setting-row">
        <div class="setting-info">
          <div class="setting-label">Ray Tracing da Camada</div>
          <div class="setting-desc">Desligar evita construir estruturas BVH/TLAS pesadas e economiza centenas de MB de VRAM.</div>
        </div>
        <div class="setting-control">
          <select class="select-box" data-launch-field="rt">
            <option value="off"${config.launch.rt === 'off' ? ' selected' : ''}>Desligado (Mais FPS / Menos VRAM)</option>
            <option value="hardware"${config.launch.rt === 'hardware' ? ' selected' : ''}>Hardware DXR 1.1</option>
          </select>
        </div>
      </div>
      <div class="setting-row">
        <div class="setting-info">
          <div class="setting-label">Orcamento de Streaming (Stream Budget MB)</div>
          <div class="setting-desc">Limite alvo do pool de streaming (ex: 1280 MB para 4 GB VRAM). Deixe vazio para automatico.</div>
        </div>
        <div class="setting-control">
          <input class="text-input" type="number" min="256" max="16384" placeholder="Auto" value="${config.launch.streamBudget ?? ''}" data-launch-num="streamBudget" />
        </div>
      </div>
      <div class="setting-row">
        <div class="setting-info">
          <div class="setting-label">Limite da GPU (Card Budget MB)</div>
          <div class="setting-desc">Sobrescreve manualmente o teto de VRAM reportado pelo DXGI. Vazio usa o automatico.</div>
        </div>
        <div class="setting-control">
          <input class="text-input" type="number" min="1024" max="32768" placeholder="Auto" value="${config.launch.cardBudget ?? ''}" data-launch-num="cardBudget" />
        </div>
      </div>
      <div class="setting-row">
        <div class="setting-info">
          <div class="setting-label">Mips Retidos em Cache (MB)</div>
          <div class="setting-desc">Quantidade de mips mantidos em cache na VRAM (ex: 64 MB em 4 GB VRAM).</div>
        </div>
        <div class="setting-control">
          <input class="text-input" type="number" min="0" max="2048" placeholder="Auto" value="${config.launch.keptMipsMb ?? ''}" data-launch-num="keptMipsMb" />
        </div>
      </div>
      <div class="setting-row">
        <div class="setting-info">
          <div class="setting-label">Threads de Compilacao (Subrender Workers)</div>
          <div class="setting-desc">Define quantos workers paralelizam criacao de pipelines (5 a 8).</div>
        </div>
        <div class="setting-control">
          <select class="select-box" data-launch-int="subrenderWorkers">
            ${[5, 6, 7, 8]
              .map(
                (n) =>
                  `<option value="${n}"${config!.launch.subrenderWorkers === n ? ' selected' : ''}>${n} workers</option>`,
              )
              .join('')}
          </select>
        </div>
      </div>
      <div class="setting-row">
        <div class="setting-info">
          <div class="setting-label">Overlay de Desempenho no Jogo (F9)</div>
          <div class="setting-desc">Mostra FPS, frame-time, CPU, RAM e detalhamento de memoria VRAM ao vivo.</div>
        </div>
        <div class="setting-control">
          <select class="select-box" data-launch-bool="perfOverlay">
            <option value="0"${!config.launch.perfOverlay ? ' selected' : ''}>Desligado</option>
            <option value="1"${config.launch.perfOverlay ? ' selected' : ''}>Ligado</option>
          </select>
        </div>
      </div>
      <div class="setting-row">
        <div class="setting-info">
          <div class="setting-label">Pular Introducao / Video Inicial</div>
          <div class="setting-desc">Inicia o jogo diretamente sem reproduzir videos Bink iniciais.</div>
        </div>
        <div class="setting-control">
          <select class="select-box" data-launch-bool="skipIntro">
            <option value="1"${config.launch.skipIntro ? ' selected' : ''}>Ligado</option>
            <option value="0"${!config.launch.skipIntro ? ' selected' : ''}>Desligado</option>
          </select>
        </div>
      </div>
      <div class="setting-row">
        <div class="setting-info">
          <div class="setting-label">Minimizar Launcher ao Jogar</div>
          <div class="setting-desc">Minimiza esta janela automaticamente quando o jogo abre.</div>
        </div>
        <div class="setting-control">
          <select class="select-box" data-launch-bool="autoMinimize">
            <option value="1"${config.launch.autoMinimize ? ' selected' : ''}>Ligado</option>
            <option value="0"${!config.launch.autoMinimize ? ' selected' : ''}>Desligado</option>
          </select>
        </div>
      </div>
    </div>

    ${renderSettingRows(groups)}
  `
}

function renderControlsTab(): string {
  if (!bindingsPayload) {
    return `<div class="empty-note">Carregando arquivo bindings.ini...</div>`
  }
  const b = bindingsPayload.bindings
  return `
    <div class="card" style="display:flex;align-items:center;justify-content:space-between;gap:14px">
      <div>
        <div class="card-title">Mapeamento Estilo MiniXS (Mouse + Teclado)</div>
        <div class="card-desc">Arquivo: ${esc(bindingsPayload.path)} (${bindingsPayload.exists ? 'salvo' : 'padrao em memoria'})</div>
      </div>
      <button class="btn btn-sm" data-action="reset-bindings">Restaurar Padrao MiniXS</button>
    </div>

    <div class="setting-group">
      <div class="section-heading">Comportamento de Mouse, Camera e Direcao</div>
      <div class="setting-row">
        <div class="setting-info">
          <div class="setting-label">Mira Nativa 1:1 (Sem Delay)</div>
          <div class="setting-desc">Injeta leitura raw-input 1:1 diretamente na camera sem passar por emulacao de stick.</div>
        </div>
        <div class="setting-control">
          <select class="select-box" data-bind-bool="nativeAim">
            <option value="1"${b.nativeAim ? ' selected' : ''}>Ligado</option>
            <option value="0"${!b.nativeAim ? ' selected' : ''}>Desligado</option>
          </select>
        </div>
      </div>
      <div class="setting-row">
        <div class="setting-info">
          <div class="setting-label">Sensibilidade da Mira Nativa</div>
          <div class="setting-desc">Padrao: 0.0015 (radianos por contagem do mouse).</div>
        </div>
        <div class="setting-control">
          <input class="text-input" type="number" step="0.0001" min="0.0001" max="0.05" value="${b.aimSensitivity}" data-bind-float="aimSensitivity" />
        </div>
      </div>
      <div class="setting-row">
        <div class="setting-info">
          <div class="setting-label">Inverter Eixo Y</div>
          <div class="setting-desc">Inverte movimento vertical do mouse na camera.</div>
        </div>
        <div class="setting-control">
          <select class="select-box" data-bind-bool="invertY">
            <option value="0"${!b.invertY ? ' selected' : ''}>Desligado</option>
            <option value="1"${b.invertY ? ' selected' : ''}>Ligado</option>
          </select>
        </div>
      </div>
      <div class="setting-row">
        <div class="setting-info">
          <div class="setting-label">Mouse em Menus e Mapa</div>
          <div class="setting-desc">Habilita ponteiro real, clique, arraste e zoom no mapa e menus.</div>
        </div>
        <div class="setting-control">
          <select class="select-box" data-bind-bool="menuMouse">
            <option value="1"${b.menuMouse ? ' selected' : ''}>Ligado</option>
            <option value="0"${!b.menuMouse ? ' selected' : ''}>Desligado</option>
          </select>
        </div>
      </div>
      <div class="setting-row">
        <div class="setting-info">
          <div class="setting-label">Direcao de Veiculos no Teclado (W/S)</div>
          <div class="setting-desc">Usa W e S para acelerar e frear em carros/barcos.</div>
        </div>
        <div class="setting-control">
          <select class="select-box" data-bind-bool="keyboardDriving">
            <option value="1"${b.keyboardDriving ? ' selected' : ''}>Ligado</option>
            <option value="0"${!b.keyboardDriving ? ' selected' : ''}>Desligado</option>
          </select>
        </div>
      </div>
      <div class="setting-row">
        <div class="setting-info">
          <div class="setting-label">Auto-Centralizacao da Camera em Veiculos</div>
          <div class="setting-desc">Auto aguarda movimento antes de recentralizar enquanto voce olha com o mouse.</div>
        </div>
        <div class="setting-control">
          <select class="select-box" data-bind-str="vehicleAutoCenter">
            <option value="auto"${b.vehicleAutoCenter === 'auto' ? ' selected' : ''}>Automatico (Atraso 1.5s)</option>
            <option value="off"${b.vehicleAutoCenter === 'off' ? ' selected' : ''}>Desligado</option>
            <option value="on"${b.vehicleAutoCenter === 'on' ? ' selected' : ''}>Original do Console</option>
          </select>
        </div>
      </div>
      <div class="setting-row">
        <div class="setting-info">
          <div class="setting-label">Estilo de Icones na Tela (Prompts)</div>
          <div class="setting-desc">Controla quais icones aparecem nos avisos e tutoriais do jogo.</div>
        </div>
        <div class="setting-control">
          <select class="select-box" data-bind-str="prompts">
            <option value="auto"${b.prompts === 'auto' ? ' selected' : ''}>Automatico</option>
            <option value="keys"${b.prompts === 'keys' ? ' selected' : ''}>Teclado / Mouse</option>
            <option value="xbox"${b.prompts === 'xbox' ? ' selected' : ''}>Xbox</option>
            <option value="playstation"${b.prompts === 'playstation' ? ' selected' : ''}>PlayStation</option>
          </select>
        </div>
      </div>
      <div class="setting-row">
        <div class="setting-info">
          <div class="setting-label">Modo de Corrida (SprintMode)</div>
          <div class="setting-desc">Define como a tecla opcional Sprint aciona corrida no motor.</div>
        </div>
        <div class="setting-control">
          <select class="select-box" data-bind-str="sprintMode">
            <option value="tap"${b.sprintMode === 'tap' ? ' selected' : ''}>Tap A</option>
            <option value="holda"${b.sprintMode === 'holda' ? ' selected' : ''}>Segurar A</option>
            <option value="click"${b.sprintMode === 'click' ? ' selected' : ''}>Clique LS</option>
            <option value="hold"${b.sprintMode === 'hold' ? ' selected' : ''}>Segurar LS</option>
          </select>
        </div>
      </div>
      <div class="setting-row">
        <div class="setting-info">
          <div class="setting-label">Acoes Nativas (Farois, Ombro, Mergulho)</div>
          <div class="setting-desc">Ponte direta de PC para farois, troca de ombro, arremesso rapido e mira veicular.</div>
        </div>
        <div class="setting-control">
          <select class="select-box" data-bind-bool="nativeActions">
            <option value="1"${b.nativeActions ? ' selected' : ''}>Ligado</option>
            <option value="0"${!b.nativeActions ? ' selected' : ''}>Desligado</option>
          </select>
        </div>
      </div>
    </div>

    ${CONTROL_GROUPS.map(
      (grp) => `
      <div class="setting-group">
        <div class="section-heading">${esc(grp.title)}</div>
        ${grp.actions
          .map((act) => {
            const keys = b.keys[act.key] ?? []
            const isListening = captureAction === act.key
            return `
              <div class="setting-row">
                <div class="setting-info">
                  <div class="setting-label">${esc(act.label)}</div>
                  <div class="setting-desc">${esc(act.description)}</div>
                </div>
                <div class="setting-control">
                  <div class="key-chip-wrap">
                    ${
                      keys.length === 0
                        ? `<span class="key-chip" style="color:var(--fg-subtle)">Nenhuma</span>`
                        : keys
                            .map(
                              (k, idx) =>
                                `<button class="key-chip" data-remove-key="${esc(act.key)}" data-key-idx="${idx}" title="Clique para remover">${esc(k)}</button>`,
                            )
                            .join('')
                    }
                    <button class="btn btn-sm${isListening ? ' btn-primary' : ''}" data-capture-key="${esc(act.key)}">
                      ${isListening ? 'Pressione uma tecla... (Esc cancela)' : 'Adicionar Tecla'}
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

  return `
    <div class="card" style="display:flex;align-items:center;justify-content:space-between;gap:16px">
      <div>
        <div class="card-title">Gerenciador de Runtimes e Bibliotecas Externas</div>
        <div class="card-desc">Baixa automaticamente D3D12 Agility SDK, SDL3, NVIDIA DLSS, Streamline, FSR e XeSS na pasta do executavel.</div>
        ${
          runtimeProgress
            ? `<div class="card-desc" style="color:#93c5fd;margin-top:6px">${esc(runtimeProgress.message)}</div>
               ${
                 progressPct !== null
                   ? `<div class="progress-track"><div class="progress-fill" style="width:${progressPct}%"></div></div>`
                   : ''
               }`
            : ''
        }
      </div>
      <div style="display:flex;gap:8px;flex-shrink:0">
        <button class="btn btn-sm" data-action="refresh-runtimes"${installingRuntime ? ' disabled' : ''}>Atualizar Lista</button>
        <button class="btn btn-primary btn-sm" data-install-runtime="all"${installingRuntime ? ' disabled' : ''}>
          ${installingRuntime ? 'Baixando...' : 'Baixar Pendentes'}
        </button>
      </div>
    </div>

    <div class="setting-group">
      ${
        packages.length === 0
          ? `<div class="empty-note">Defina o executavel do motor na aba Inicio ou clique em Atualizar Lista.</div>`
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
                return `
                  <div class="runtime-card">
                    <div class="setting-info">
                      <div class="setting-label">
                        <span>${esc(pkg.title)}</span>
                        <span class="runtime-badge ${badgeCls}">${statusLabel}</span>
                        ${pkg.folder ? `<span class="setting-tag">${esc(pkg.folder)}/</span>` : ''}
                      </div>
                      <div class="setting-desc">${esc(pkg.detail)}</div>
                      ${
                        pkg.missing.length > 0
                          ? `<div class="setting-desc" style="color:#fca5a5">Arquivos ausentes: ${esc(pkg.missing.join(', '))}</div>`
                          : ''
                      }
                      ${
                        pkg.mismatched.length > 0
                          ? `<div class="setting-desc" style="color:#fde68a">Hash divergente: ${esc(pkg.mismatched.join(', '))}</div>`
                          : ''
                      }
                    </div>
                    <div style="display:flex;gap:8px;flex-shrink:0">
                      <button class="btn btn-sm" data-import-runtime="${esc(pkg.id)}"${installingRuntime ? ' disabled' : ''}>Importar</button>
                      <button class="btn btn-primary btn-sm" data-install-runtime="${esc(pkg.id)}"${installingRuntime ? ' disabled' : ''}>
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
  return `
    <div style="display:flex;align-items:center;justify-content:space-between;gap:12px">
      <div class="pill-bar">
        <button class="pill${logFilter === 'all' ? ' active' : ''}" data-log-filter="all">Tudo (${logs.length})</button>
        <button class="pill${logFilter === 'game' ? ' active' : ''}" data-log-filter="game">Jogo</button>
        <button class="pill${logFilter === 'shaders' ? ' active' : ''}" data-log-filter="shaders">Shaders / Pipelines</button>
      </div>
      <div style="display:flex;gap:8px">
        <button class="btn btn-sm" data-action="open-logs">Abrir Pasta de Logs</button>
        <button class="btn btn-sm" data-action="clear-logs">Limpar Console</button>
      </div>
    </div>
    <div class="console-box" id="console-scroll">
      ${
        filtered.length === 0
          ? `<div style="color:var(--fg-subtle)">Nenhuma linha registrada nesta sessao ainda.</div>`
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

function renderActiveBody(): string {
  switch (activeTab) {
    case 'home':
      return renderHomeTab()
    case 'video':
      return renderVideoTab()
    case 'graphics':
      return renderGraphicsTab()
    case 'performance':
      return renderPerformanceTab()
    case 'controls':
      return renderControlsTab()
    case 'runtimes':
      return renderRuntimesTab()
    case 'console':
      return renderConsoleTab()
  }
}

function tabSubtitle(tab: TabId): string {
  switch (tab) {
    case 'home':
      return 'Diretorios, status do PC e inicializacao direta'
    case 'video':
      return 'Resolucao, V-Sync, taxa de quadros, DLSS, DLAA, FSR, XeSS, TAA e Frame Gen'
    case 'graphics':
      return 'Todas as opcoes de texturas, agua, terreno, vegetacao, sombras, luz e efeitos'
    case 'performance':
      return 'Perfis de VRAM, limites de streaming, threads e otimizacoes do motor'
    case 'controls':
      return 'Mapeamento completo teclado e mouse estilo MiniXS em bindings.ini'
    case 'runtimes':
      return 'Download e verificacao de DLLs externas (D3D12, SDL3, DLSS, FSR, XeSS)'
    case 'console':
      return 'Saida em tempo real do motor e diagnostico'
  }
}

function render(): void {
  const currentTabMeta = TABS.find((t) => t.id === activeTab)!
  const showSearch = activeTab === 'video' || activeTab === 'graphics' || activeTab === 'performance'
  appRoot.innerHTML = `
    <div class="shell">
      ${renderTitlebar()}
      <div class="workspace">
        ${renderSidebar()}
        <main class="content">
          <div class="page-header">
            <div>
              <div class="page-title">${esc(currentTabMeta.label)}</div>
              <div class="page-subtitle">${esc(tabSubtitle(activeTab))}</div>
            </div>
            ${
              showSearch
                ? `<input class="search-input" type="search" id="setting-search" placeholder="Filtrar configuracao..." value="${esc(settingSearch)}" />`
                : ''
            }
          </div>
          <div class="page-body" id="page-body">
            ${renderActiveBody()}
          </div>
        </main>
      </div>
    </div>
  `
  wireHandlers()
  if (activeTab === 'console') {
    const box = document.getElementById('console-scroll')
    if (box) box.scrollTop = box.scrollHeight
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

function installGlobalCaptureListeners(): void {
  window.addEventListener(
    'keydown',
    (ev) => {
      if (!captureAction) return
      ev.preventDefault()
      ev.stopPropagation()
      if (ev.key === 'Escape') {
        captureAction = null
        render()
        return
      }
      const mapped = mapKeyboardCode(ev)
      if (mapped) addCapturedKey(mapped)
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
      render()
    }
  })

  document.querySelectorAll<HTMLButtonElement>('[data-goto]').forEach((btn) => {
    btn.onclick = () => {
      activeTab = (btn.dataset.goto as TabId) ?? 'home'
      render()
    }
  })

  const searchInput = document.getElementById('setting-search') as HTMLInputElement | null
  if (searchInput) {
    searchInput.oninput = () => {
      const pos = searchInput.selectionStart ?? searchInput.value.length
      settingSearch = searchInput.value
      render()
      const ref = document.getElementById('setting-search') as HTMLInputElement | null
      ref?.focus()
      ref?.setSelectionRange(pos, pos)
    }
  }

  document.querySelectorAll<HTMLButtonElement>('[data-section-pill]').forEach((btn) => {
    btn.onclick = () => {
      graphicsSectionFilter = btn.dataset.sectionPill ?? 'Todas'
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

  document.querySelectorAll<HTMLButtonElement>('[data-action]').forEach((btn) => {
    btn.onclick = async () => {
      const act = btn.dataset.action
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

  document.querySelectorAll<HTMLSelectElement>('[data-launch-field]').forEach((sel) => {
    sel.onchange = () => {
      if (!config) return
      const field = sel.dataset.launchField as 'console' | 'rt' | 'dlssPreset' | 'dlssInt8'
      config.launch[field] = sel.value
      enqueueConfigSave(field)
      render()
    }
  })

  document.querySelectorAll<HTMLSelectElement>('[data-launch-bool]').forEach((sel) => {
    sel.onchange = () => {
      if (!config) return
      const field = sel.dataset.launchBool as
        | 'vsync'
        | 'allowTearing'
        | 'ultrawide'
        | 'perfOverlay'
        | 'skipIntro'
        | 'autoMinimize'
      config.launch[field] = sel.value === '1'
      enqueueConfigSave(field)
    }
  })

  document.querySelectorAll<HTMLSelectElement>('[data-launch-int]').forEach((sel) => {
    sel.onchange = () => {
      if (!config) return
      const field = sel.dataset.launchInt as 'subrenderWorkers'
      config.launch[field] = Number(sel.value)
      enqueueConfigSave(field)
    }
  })

  document.querySelectorAll<HTMLInputElement>('[data-launch-num]').forEach((inp) => {
    inp.onchange = () => {
      if (!config) return
      const field = inp.dataset.launchNum as 'streamBudget' | 'cardBudget' | 'keptMipsMb'
      const trimmed = inp.value.trim()
      config.launch[field] = trimmed === '' ? null : Number(trimmed)
      enqueueConfigSave(field)
    }
  })

  document.querySelectorAll<HTMLButtonElement>('[data-preset]').forEach((btn) => {
    btn.onclick = () => {
      const id = btn.dataset.preset as '4gb' | 'balanced' | 'quality' | 'reset'
      void applyPerformancePreset(id)
    }
  })

  document.querySelectorAll<HTMLSelectElement>('[data-bind-bool]').forEach((sel) => {
    sel.onchange = () => {
      if (!bindingsPayload) return
      const field = sel.dataset.bindBool as
        | 'nativeAim'
        | 'invertY'
        | 'menuMouse'
        | 'keyboardDriving'
        | 'nativeActions'
      bindingsPayload.bindings[field] = sel.value === '1'
      scheduleBindingsSave()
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
    }
  })

  document.querySelectorAll<HTMLInputElement>('[data-bind-float]').forEach((inp) => {
    inp.onchange = () => {
      if (!bindingsPayload) return
      const val = Number(inp.value)
      if (!Number.isNaN(val) && val > 0) {
        const field = inp.dataset.bindFloat as keyof Pick<Bindings, 'aimSensitivity'>
        bindingsPayload.bindings[field] = val
        scheduleBindingsSave()
      }
    }
  })

  document.querySelectorAll<HTMLButtonElement>('[data-capture-key]').forEach((btn) => {
    btn.onclick = () => {
      const act = btn.dataset.captureKey!
      captureAction = captureAction === act ? null : act
      render()
    }
  })

  document.querySelectorAll<HTMLButtonElement>('[data-remove-key]').forEach((btn) => {
    btn.onclick = () => {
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
    btn.onclick = async () => {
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
    btn.onclick = async () => {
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
