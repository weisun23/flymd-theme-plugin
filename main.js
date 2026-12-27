// flymd 主题管理器插件
// 单文件 ESM 入口。挂在 flymd 的 context API 上：
//   activate(context) / deactivate() / openSettings(context)

// ============================================================
// 常量
// ============================================================

const PLUGIN_ID = 'theme-manager'
const STYLE_TAG_ID = 'flymd-theme-plugin-injected'
const STORAGE_KEY_INDEX = 'themesIndex'        // { id: { name, author, version, description, source } }
const STORAGE_KEY_CURRENT = 'currentThemeId'   // 当前应用的主题 id

const STORAGE_KEY_LIBRARY = 'themeLibraryDir'   // 用户明确选定的本地主题库
const META_KEYS = ['id', 'name', 'author', 'version', 'description', 'category', 'main']

// 主题数据根目录（在 activate 时填充）
let THEMES_ROOT = ''

// 宿主保留 children 引用，原地更新即可同步菜单，无需重复注册。
const menuChildren = []
let removeMenuItem = null
let menuObserver = null
let cachedCurrentId = null
let CTX = null
let closeSettings = null
let batchProgress = null
let applyQueue = Promise.resolve()
const LIBRARY_REPO = 'weisun23/flymd-theme-list'

// ============================================================
// 工具：字符串与路径
// ============================================================

function slugify(str) {
  if (!str) return ''
  return String(str)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9一-龥\-_]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
}

function isWindowsPath(p) {
  return /^[a-zA-Z]:[\\/]/.test(p) || p.includes('\\')
}

function joinPath(...parts) {
  const useBackslash = parts.some((p) => p && isWindowsPath(p))
  const sep = useBackslash ? '\\' : '/'
  const cleaned = parts
    .filter((p) => p !== undefined && p !== null && p !== '')
    .map((p, i) => {
      let s = String(p)
      if (i > 0) s = s.replace(/^[\\/]+/, '')
      if (i < parts.length - 1) s = s.replace(/[\\/]+$/, '')
      return s
    })
  return cleaned.join(sep)
}

function basename(p) {
  if (!p) return ''
  const s = String(p).replace(/[\\/]+$/, '')
  const idx = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'))
  return idx >= 0 ? s.slice(idx + 1) : s
}

function dirname(p) {
  if (!p) return ''
  const s = String(p).replace(/[\\/]+$/, '')
  const idx = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'))
  return idx >= 0 ? s.slice(0, idx) : ''
}

// ============================================================
// 工具：CSS 元数据解析
// ============================================================

/** 只取开头的连续元数据，以免母版的注释覆盖另存主题的标识。 */
function parseCssMeta(cssText) {
  const meta = {}
  const prefix = String(cssText || '').slice(0, 4096).split(BASE_MARKER)[0]
  const head = prefix.match(/^(?:\s*\/\*[\s\S]*?\*\/)+/)?.[0] || ''
  for (const [, key, value] of head.matchAll(/\/\*\s*@([\w-]+)\s+([^*]+?)\s*\*\//g)) {
    const field = key.toLowerCase()
    if (META_KEYS.includes(field) && !meta[field]) meta[field] = value.trim()
  }
  return meta
}

/** 主题 ID 同时作为目录名和索引键，禁止各平台的路径转义和保留名。 */
function validId(id) {
  return typeof id === 'string' && id.length > 0 && id.length <= 128 && id === id.trim() &&
    !/[\\/:*?"<>|\x00-\x1f]|\.$/.test(id) && !/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(id) &&
    !Object.prototype.hasOwnProperty.call(Object.prototype, id)
}

/** 主题清单与相对资源仅能引用包内文件。 */
function relativeFile(path) {
  if (typeof path !== 'string') throw new Error('主题文件路径不是字符串')
  const rel = path.replace(/\\/g, '/').replace(/^\.\//, '')
  if (rel.split('/').some(part => !validId(part))) throw new Error('主题内的路径无效：' + path)
  return rel
}

// 把元数据写回 css 头部（用于把单文件主题统一规范化）
function buildHeaderComment(meta) {
  const lines = []
  for (const k of ['id', 'name', 'author', 'version', 'category', 'description']) {
    if (meta[k]) lines.push('/* @' + k + ' ' + String(meta[k]).replace(/\*\//g, '* /') + ' */')
  }
  return lines.length ? lines.join('\n') + '\n' : ''
}

// ============================================================
// 工具：URL 解析（GitHub）
// ============================================================

function parseGithubInput(input) {
  if (!input) return null
  const s = String(input).trim().replace(/#.*$/, '').replace(/\?.*$/, '').replace(/\/+$/, '')

  // GitHub 目录链接、单文件链接和仓库首页。
  let m = s.match(/^https?:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/(?:tree|blob)\/([^/]+)(?:\/(.+))?$/i)
  if (m) {
    return { owner: m[1], repo: m[2].replace(/\.git$/, ''), branch: m[3], path: decodeURIComponent(m[4] || '') }
  }
  m = s.match(/^(?:https?:\/\/github\.com\/|git@github\.com:)([\w.-]+)\/([\w.-]+)$/i)
  if (m) return { owner: m[1], repo: m[2].replace(/\.git$/, ''), branch: '', path: '' }

  // owner/repo/path 或 owner/repo/path@branch（子目录主题）
  m = s.match(/^([^\s/@]+)\/([^\s/@]+)\/([^\s@]+?)(?:@([^\s]+))?$/)
  if (m) return { owner: m[1], repo: m[2], branch: m[4] || '', path: m[3] }

  // owner/repo 或 owner/repo@branch
  m = s.match(/^([^\s/@]+)\/([^\s/@]+)(?:@([^\s/]+))?$/)
  if (m) return { owner: m[1], repo: m[2], branch: m[3] || '', path: '' }

  return null
}

function rawUrl(g, path, branch) {
  const b = branch || g.branch || 'main'
  const file = relativeFile(path).split('/').map(encodeURIComponent).join('/')
  return 'https://raw.githubusercontent.com/' + g.owner + '/' + g.repo + '/' + b + '/' + file
}

// ============================================================
// 工具：HTTP 拉取
// ============================================================

async function fetchText(url) {
  if (!/^https?:\/\//i.test(url)) throw new Error('请输入 HTTP 或 HTTPS 主题地址')
  const result = await fetchTextWithStatus(url)
  if (result.text == null) throw new Error((result.error || '下载失败') + ' @ ' + new URL(url).hostname)
  return result.text
}

// 同时返回 HTTP 状态，用于区分"找不到"与"被限流"
async function fetchTextWithStatus(url) {
  try {
    if (!CTX || !CTX.http) return { text: null, status: 0, error: 'http API 不可用' }
    // 避免网络阻塞时窗口长期停在导入状态，用户可在超时后重试。
    const signal = typeof globalThis.AbortSignal?.timeout === 'function' ? AbortSignal.timeout(15000) : undefined
    const resp = await CTX.http.fetch(url, { method: 'GET', signal })
    if (!resp) return { text: null, status: 0, error: 'no response' }
    const status = resp.status || resp.statusCode || 0
    const ok = resp.ok !== undefined ? resp.ok : (status >= 200 && status < 300)
    if (!ok) return { text: null, status, error: 'HTTP ' + status }
    let text = null
    if (typeof resp.text === 'function') text = await resp.text()
    else if (typeof resp.data === 'string') text = resp.data
    else if (typeof resp.body === 'string') text = resp.body
    else if (resp.data && (resp.data instanceof ArrayBuffer || (resp.data.buffer instanceof ArrayBuffer))) {
      text = new TextDecoder('utf-8').decode(resp.data)
    }
    if (text == null) return { text: null, status, error: 'no text content' }
    return { text, status, error: null }
  } catch (e) {
    const error = ['TimeoutError', 'AbortError'].includes(e?.name) ? '下载超时，请稍后重试' : e?.message || String(e)
    return { text: null, status: 0, error }
  }
}

// 在多个分支候选下尝试拉取一个相对路径
async function fetchFromBranches(g, path, branches) {
  for (const b of branches) {
    const result = await fetchTextWithStatus(rawUrl(g, path, b))
    if (result.text != null) return { text: result.text, branch: b }
    if (result.status !== 404) throw new Error(path + ' 下载失败：' + result.error)
  }
  return null
}

// ============================================================
// 文件系统适配
// ============================================================

async function ensureDir(absPath) {
  if (!absPath) throw new Error('无法获取主题目录')
  if (CTX.ensureDir) {
    if (await CTX.ensureDir(absPath) === false) throw new Error('无法创建目录：' + absPath)
    return
  }
  try {
    await CTX.invoke('plugin:fs|mkdir', { path: absPath, options: { recursive: true } })
  } catch {
    await CTX.invoke('plugin:fs|create_dir', { path: absPath, recursive: true })
  }
}

async function readText(path) {
  if (typeof CTX.readTextFile === 'function') {
    return await CTX.readTextFile(path)
  }
  // fallback：用 readFileBinary 解码
  const bytes = await CTX.readFileBinary(path)
  if (typeof TextDecoder !== 'undefined') {
    return new TextDecoder('utf-8').decode(bytes)
  }
  let s = ''
  for (const b of bytes) s += String.fromCharCode(b)
  return s
}

async function pathExists(path) {
  try {
    return await CTX.exists(path)
  } catch {
    return false
  }
}

const ASSET_EXTS = /\.(png|jpe?g|gif|svg|webp|ico|bmp|avif|woff2?|ttf|otf|eot)$/i

/** 只处理 CSS 直接引用的包内图片和字体，避免把下载目录的其他文件一并复制。 */
function cssAssets(cssText) {
  const assets = new Map()
  const pattern = /url\(\s*(?:"([^"]+)"|'([^']+)'|([^)'"\s]+))\s*\)/gi
  for (const [token, doubleQuoted, quoted, plain] of cssText.matchAll(pattern)) {
    const raw = doubleQuoted || quoted || plain
    if (/^(?:[a-z]+:|\/\/|#|\/)/i.test(raw)) continue
    const file = raw.split(/[?#]/)[0]
    if (!ASSET_EXTS.test(file)) continue
    const rel = relativeFile(decodeURIComponent(file))
    if (!assets.has(rel)) assets.set(rel, new Set())
    assets.get(rel).add(token)
  }
  return assets
}

/** 仅收集包内的相对图片和字体。在线主题内联后可离线使用，本地主题另存副本后也不依赖原目录。 */
async function inlineCssAssets(cssText, sourceDir) {
  const remote = /^https?:\/\//i.test(sourceDir)
  let total = 0
  for (const [rel, tokens] of cssAssets(cssText)) {
    let bytes
    if (remote) {
      // cssAssets 已拒绝越界路径。按段编码，保证远程下载始终限定在样式文件的同一目录下。
      const url = new URL(rel.split('/').map(encodeURIComponent).join('/'), sourceDir)
      const signal = typeof globalThis.AbortSignal?.timeout === 'function' ? AbortSignal.timeout(30000) : undefined
      const response = await CTX.http.fetch(url.href, { method: 'GET', signal })
      if (!response?.ok) throw new Error('主题资源下载失败：' + rel + '（HTTP ' + (response?.status || 0) + '）')
      const size = Number(response.headers?.get('content-length'))
      if (total + size > 24 * 1024 * 1024) throw new Error('在线主题资源超过 24 MB，请下载后从本地安装')
      bytes = new Uint8Array(await response.arrayBuffer())
      if (!bytes.length) throw new Error('主题资源内容为空：' + rel)
      total += bytes.length
      if (total > 24 * 1024 * 1024) throw new Error('在线主题资源超过 24 MB，请下载后从本地安装')
    } else {
      const file = joinPath(sourceDir, rel)
      if (!(await pathExists(file))) {
        console.warn('[主题管理器] 找不到主题资源', rel)
        continue
      }
      bytes = await CTX.readFileBinary(file)
    }
    const parts = []
    for (let i = 0; i < bytes.length; i += 0x8000) {
      parts.push(String.fromCharCode(...bytes.subarray(i, i + 0x8000)))
    }
    const url = 'url("data:' + mimeForExt(rel.split('.').pop()) + ';base64,' + btoa(parts.join('')) + '")'
    for (const token of tokens) cssText = cssText.replaceAll(token, url)
  }
  return cssText
}

function mimeForExt(ext) {
  switch ((ext || '').toLowerCase()) {
    case 'png': return 'image/png'
    case 'jpg':
    case 'jpeg': return 'image/jpeg'
    case 'gif': return 'image/gif'
    case 'svg': return 'image/svg+xml'
    case 'webp': return 'image/webp'
    case 'ico': return 'image/x-icon'
    case 'bmp': return 'image/bmp'
    case 'avif': return 'image/avif'
    case 'woff': return 'font/woff'
    case 'woff2': return 'font/woff2'
    case 'ttf': return 'font/ttf'
    case 'otf': return 'font/otf'
    default: return 'application/octet-stream'
  }
}

/** 删除失败时保留索引，避免目录还在却提示已删除。 */
async function removeThemeDir(dir) {
  if (!(await pathExists(dir))) return
  if (CTX.removePath) {
    if (await CTX.removePath(dir, { recursive: true }) === false) throw new Error('无法删除目录：' + dir)
    return
  }
  await CTX.invoke('plugin:fs|remove', { path: dir, options: { recursive: true } })
}

// 在文件管理器中打开目录（best-effort）
async function revealInExplorer(absPath) {
  // 标准 Tauri opener 插件
  try {
    await CTX.invoke('plugin:opener|open_path', { path: absPath })
    return true
  } catch {}
  try {
    await CTX.invoke('plugin:shell|open', { path: absPath })
    return true
  } catch {}
  // flymd 自己可能挂的命令
  try {
    await CTX.invoke('flymd_open_path', { path: absPath })
    return true
  } catch {}
  return false
}

// ============================================================
// 主题根目录解析
// ============================================================
//
// 保留早期 Windows 版本已使用的目录，防止升级后找不到旧主题。
const LEGACY_ROOT = 'C:/Users/Public/com.flymd/flymd/themes'
const legacyIds = new Set()

async function resolveThemesRoot() {
  let root = ''
  try {
    const local = await CTX.invoke('plugin:path|local_data_dir')
    if (typeof local === 'string' && local) root = joinPath(local, 'com.flymd', 'flymd', 'themes')
  } catch { /* 新版宿主提供插件数据目录。 */ }

  if (!root && CTX.getPluginDataDir) {
    try {
      const dir = await CTX.getPluginDataDir()
      if (dir) root = joinPath(dirname(dirname(dirname(dir))), 'themes')
    } catch { /* 没有打开笔记库时，使用插件安装目录定位应用数据。 */ }
  }
  if (!root && CTX.getAssetUrl) {
    const path = decodeURIComponent(CTX.getAssetUrl('manifest.json') || '')
      .replace(/^(?:https?|asset):\/\/[^/]+\//i, '').replace(/\\/g, '/')
    const suffix = '/flymd/plugins/' + PLUGIN_ID + '/manifest.json'
    if (path.endsWith(suffix)) root = path.slice(0, -suffix.length) + '/flymd/themes'
  }
  if (!root) throw new Error('无法定位主题目录，请打开笔记库后重试')
  // 只兼容索引中已有的旧文件。新主题及个人背景图片始终写入当前用户目录。
  legacyIds.clear()
  if (isWindowsPath(root) && await pathExists(LEGACY_ROOT)) {
    for (const id of Object.keys(await loadIndex())) {
      if (await pathExists(joinPath(root, id, 'style.css'))) continue
      if (await pathExists(joinPath(LEGACY_ROOT, id, 'style.css'))) legacyIds.add(id)
    }
  }
  return root
}

// ============================================================
// 主题索引（storage 中存清单，磁盘存内容）
// ============================================================

async function loadIndex() {
  const idx = await CTX.storage.get(STORAGE_KEY_INDEX)
  if (!idx || typeof idx !== 'object' || Array.isArray(idx)) return {}
  return Object.fromEntries(Object.entries(idx).filter(([id, meta]) => validId(id) && meta && typeof meta === 'object'))
}

async function saveIndex(idx, id) {
  // 宿主 storage.set 在没有可用存储时也可能正常返回，读回本次变更以免误报成功。
  await CTX.storage.set(STORAGE_KEY_INDEX, idx)
  const saved = await CTX.storage.get(STORAGE_KEY_INDEX)
  if (!saved || saved[id]?.installedAt !== idx[id]?.installedAt || !!saved[id] !== !!idx[id]) {
    throw new Error('主题索引没有保存成功，请检查 FlyMD 数据目录')
  }
}

async function loadCurrentId() {
  const id = await CTX.storage.get(STORAGE_KEY_CURRENT)
  return validId(id) ? id : null
}

async function saveCurrentId(id) {
  await CTX.storage.set(STORAGE_KEY_CURRENT, id || null)
  if (await loadCurrentId() !== (id || null)) throw new Error('无法保存当前主题')
}

function buildThemeDir(id) {
  if (!THEMES_ROOT || !validId(id)) throw new Error('主题目录或 ID 无效')
  return joinPath(legacyIds.has(id) ? LEGACY_ROOT : THEMES_ROOT, id)
}

function buildThemeCssPath(id) {
  return joinPath(buildThemeDir(id), 'style.css')
}

function buildThemeJsonPath(id) {
  return joinPath(buildThemeDir(id), 'theme.json')
}

async function readThemeCss(id) {
  const path = buildThemeCssPath(id)
  if (!(await pathExists(path))) throw new Error('主题文件丢失，请重新安装：' + id)
  const css = await readText(path)
  if (!css.trim()) throw new Error('主题样式为空：' + id)
  return inlineCssAssets(css, buildThemeDir(id))
}

/** 先读完主题、保存选择，再替换当前样式。快速连续点击时按顺序提交，失败保留原主题。 */
function applyThemeById(id, restore = false) {
  const context = CTX
  const task = applyQueue.then(async () => {
    if (!context || CTX !== context) return
    if (id && !(await loadIndex())[id]) throw new Error('主题不存在：' + id)
    const css = id ? await readThemeCss(id) : ''
    if (CTX !== context) return
    if (!restore) await saveCurrentId(id)
    if (CTX !== context) return
    let tag = document.getElementById(STYLE_TAG_ID)
    if (id) {
      if (!tag) {
        tag = document.createElement('style')
        tag.id = STYLE_TAG_ID
        document.head.appendChild(tag)
      }
      tag.dataset.themeId = id
      tag.textContent = displayCss(css)
    } else {
      tag?.remove()
    }
    cachedCurrentId = id || null
    refreshMenuChecks()
    console.info('[主题管理器] 已应用主题', id || '默认')
  })
  applyQueue = task.catch(error => console.warn('[主题管理器] 切换主题失败', id, error.message))
  return task
}

// ============================================================
// 主题安装
// ============================================================

/** 主题卡片只缓存少量色值，用于检索和展示，图片始终随主题文件留在磁盘。 */
function themePalette(css) {
  const palette = ['bg', 'fg', 'accent', 'code-bg'].map(key => {
    const color = css.match(new RegExp('--' + key + ':\\s*(#[\\da-f]{6})\\b', 'i'))?.[1]
    return color || ''
  })
  const custom = parseCustomCss(css)
  if (custom) {
    const { read, edit, wysiwyg, link, code } = custom.areas
    const surface = read || edit || wysiwyg
    palette[0] = surface?.bg || palette[0] || '#ffffff'
    palette[1] = surface?.fg || palette[1] || '#1f2328'
    palette[2] = link?.fg || palette[2]
    palette[3] = code?.bg || palette[3]
  }
  return palette
}

/** 主题库提供静态色样索引。只取展示字段，安装路径始终来自经过验证的目录名。 */
function readCatalog(text) {
  const entries = {}
  for (const [id, item] of Object.entries(JSON.parse(text))) {
    if (!validId(id) || id.startsWith('.') || !item || typeof item.name !== 'string') continue
    const { name, author, version, description, palette } = item
    if (![author, version, description].every(field => typeof field === 'string')) continue
    if (!Array.isArray(palette) || palette.length !== 4) continue
    if (!palette.every(value => typeof value === 'string' && HEX.test(value))) continue
    entries[id] = { name, author, version, description, palette }
    if (typeof item.category === 'string' && item.category.trim()) entries[id].category = item.category.trim()
  }
  if (!Object.keys(entries).length) throw new Error('主题库索引为空')
  return entries
}


/** 主题库旧版本只有内容区配色。补齐宿主在深色模式强制指定的面板、正文和代码背景。 */
function displayCss(css) {
  const marker = css.lastIndexOf(BASE_MARKER)
  const base = marker < 0 ? css : css.slice(marker + BASE_MARKER.length)
  if (parseCssMeta(base).author !== 'flymd-theme-plugin') return css
  const [bg, fg, accent] = themePalette(base.split(CUSTOM_MARKER, 1)[0])
  if (!bg || !fg) return css
  const styles = `
#app {
  --bg:${bg}; --fg:${fg}; --accent:${accent || fg};
  --muted:color-mix(in srgb,var(--fg) 72%,var(--bg));
  --border:color-mix(in srgb,var(--fg) 18%,var(--bg));
  --accent-light:color-mix(in srgb,var(--accent) 14%,transparent);
  --chrome-bg:color-mix(in srgb,var(--fg) 7%,var(--bg));
  --chrome-panel-bg:color-mix(in srgb,var(--fg) 4%,var(--bg));
}
#app .container .editor-gutter { color:color-mix(in srgb,var(--fg) 72%,var(--bg)) !important }
#app .container .editor-gutter .editor-line-number.active { color:var(--fg) !important }
#app .library { --muted:color-mix(in srgb,var(--fg) 75%,var(--bg)); color:var(--fg) !important }
#app .library :is(.lib-node, .lib-name, .lib-header, .lib-header *, .ol-item, .lib-ico),
#app .ribbon :is(.ribbon-btn,.ribbon-lib-btn), #app .tabbar-row :is(.tabbar-tab, .filename, .window-btn) {
  color:var(--fg) !important;
}
#app .library .lib-node.selected { background:var(--accent-light) !important }
#app .container .editor, #app .container .preview, #app .container .preview-body,
#app .container.wysiwyg-v2 #md-wysiwyg-root, #app .container.wysiwyg-v2 .ProseMirror {
  color:var(--fg) !important;
}
#app .container.wysiwyg-v2, #app .container.wysiwyg-v2 #md-wysiwyg-root { background-color:var(--wysiwyg-bg) !important }
#app .container .preview-body, #app .container.wysiwyg-v2 .ProseMirror { background-color:transparent !important }
body.dark-mode .container .ProseMirror :is(p, span, li) { color:inherit !important }
body.dark-mode .container :is(.preview, .ProseMirror) blockquote { color:var(--fg) !important; border-left-color:var(--accent) !important }
body.dark-mode .container :is(.preview, .ProseMirror) pre { background-color:var(--code-bg) !important; color:var(--code-fg) !important }
body.dark-mode .container :is(.preview, .ProseMirror) pre code { background-color:transparent !important; color:inherit !important }
`
  // 兼容旧版主题未声明 !important 的三处行内背景；保留用户覆盖规则的最后优先级。
  return styles + css.replace(/(--(?:bg|fg|wysiwyg-bg|preview-bg):\s*#[\da-f]{6})\s*;/gi, '$1 !important;')
}

/** 沿用 theme.json 和 style.css，覆盖前保留原内容，写入失败时恢复。 */
async function installTheme({ rawCss, manifest, sourceLabel, overwrite, sourceDir }) {
  if (typeof rawCss !== 'string' || !rawCss.trim() || /^\s*</.test(rawCss)) throw new Error('未读取到有效的主题 CSS')
  const meta = parseCssMeta(rawCss)
  const id = manifest?.id || meta.id || slugify(manifest?.name || meta.name || sourceLabel)
  if (!validId(id)) throw new Error('主题 ID 为空或包含非法字符')
  const idx = await loadIndex()
  const dir = buildThemeDir(id)
  const cssPath = buildThemeCssPath(id)
  const jsonPath = buildThemeJsonPath(id)
  const conflict = Object.keys(idx).find(key => key !== id && key.toLowerCase() === id.toLowerCase())
  if (conflict) throw new Error('主题 ID 与已安装的 ' + conflict + ' 仅大小写不同')
  const existed = await pathExists(dir)
  if ((idx[id] || existed) && !overwrite && !(await CTX.ui.confirm('主题「' + id + '」已存在，是否覆盖？'))) return null

  const finalManifest = {
    id,
    name: String(manifest?.name || meta.name || id),
    version: String(manifest?.version || meta.version || '0.0.1'),
    author: String(manifest?.author || meta.author || ''),
    description: String(manifest?.description || meta.description || ''),
    category: String(manifest?.category || meta.category || (sourceLabel === 'custom' ? '自定义' : '')).trim(),
    main: 'style.css',
    source: sourceLabel || '',
    installedAt: new Date().toISOString(),
  }
  const css = meta.id === id ? rawCss : buildHeaderComment(finalManifest) + rawCss
  const previousCss = existed && await pathExists(cssPath) ? await readText(cssPath) : null
  const previousJson = existed && await pathExists(jsonPath) ? await readText(jsonPath) : null
  const previousAssets = new Map()
  await ensureDir(dir)
  try {
    await CTX.writeTextFile(cssPath, css)
    await CTX.writeTextFile(jsonPath, JSON.stringify(finalManifest, null, 2))
    if (sourceDir) await copyThemeAssets(css, sourceDir, dir, previousAssets)
    const { name, author, version, description, category, source, installedAt } = finalManifest
    idx[id] = { name, author, version, description, category, source, installedAt, palette: themePalette(css) }
    await saveIndex(idx, id)
  } catch (error) {
    try {
      if (!existed) await removeThemeDir(dir)
      if (previousCss != null) await CTX.writeTextFile(cssPath, previousCss)
      if (previousJson != null) await CTX.writeTextFile(jsonPath, previousJson)
      for (const [path, bytes] of previousAssets) await CTX.writeFileBinary(path, bytes)
    } catch (restoreError) {
      console.error('[主题管理器] 无法还原主题文件', id, restoreError)
    }
    throw error
  }
  updateMenu(idx)
  console.info('[主题管理器] 已保存主题', id, finalManifest.version)
  return finalManifest
}

async function uninstallTheme(id) {
  const idx = await loadIndex()
  if (!idx[id]) return false
  const removed = idx[id]
  delete idx[id]
  await saveIndex(idx, id)
  try {
    await removeThemeDir(buildThemeDir(id))
  } catch (error) {
    idx[id] = removed
    await saveIndex(idx, id)
    throw error
  }
  legacyIds.delete(id)
  updateMenu(idx)
  if (cachedCurrentId === id || await loadCurrentId() === id) await applyThemeById(null)
  console.info('[主题管理器] 已移除主题', id)
  return true
}

/** 批量安装逐项落盘，避免同时覆盖索引。取消覆盖不计入成功，不自动启用最后一项。 */
async function installBatch(items, install, label) {
  const names = items.slice(0, 6).map(item => label(item)).join('、')
  const summary = names + (items.length > 6 ? ' 等' : '') + '，共 ' + items.length + ' 个主题。是否全部安装？'
  if (!(await CTX.ui.confirm(summary))) return null
  let count = 0
  let processed = 0
  const failures = []
  for (const item of items) {
    if (!CTX || batchProgress?.(processed + 1, items.length, label(item)) === false) break
    processed++
    try {
      if (await install(item)) count++
    } catch (error) {
      failures.push(label(item))
      console.warn('[主题管理器] 批量安装失败', label(item), error)
    }
  }
  const stopped = processed < items.length ? '已停止，剩余 ' + (items.length - processed) + ' 个未安装。' : ''
  const message = stopped + '已安装 ' + count + ' 个，跳过 ' + (processed - count - failures.length) +
    ' 个，失败 ' + failures.length + ' 个' + (failures.length ? '（' + failures.slice(0, 3).join('、') + '）' : '')
  CTX?.ui.notice(message, failures.length ? 'err' : 'ok', 5000)
  return { batch: true, message }
}

// ============================================================
// 三种来源的安装
// ============================================================

async function installFromUrl(url) {
  if (!url) throw new Error('URL 为空')

  // GitHub 页面 URL 自动路由到 GitHub 安装逻辑
  if (/^https?:\/\/github\.com\//i.test(url)) {
    return await installFromGithub(url)
  }

  const lower = url.toLowerCase()

  // 如果 URL 以 .json 结尾或包含 theme.json：先按 manifest 处理
  if (/\.json($|\?)/.test(lower)) {
    const jsonText = await fetchText(url)
    let manifest
    try { manifest = JSON.parse(jsonText) } catch (e) { throw new Error('manifest JSON 解析失败：' + e.message) }
    if (!manifest || typeof manifest !== 'object') throw new Error('manifest 不是对象')
    const mainPath = manifest.main || 'style.css'
    const cssUrl = new URL(mainPath, url).href
    const rawCss = await inlineCssAssets(await fetchText(cssUrl), cssUrl)
    return installTheme({ rawCss, manifest, sourceLabel: 'url:' + url })
  }

  // 否则当作 css 文件
  const rawCss = await inlineCssAssets(await fetchText(url), url)
  return installTheme({ rawCss, sourceLabel: 'url:' + url })
}

async function installFromGithub(input) {
  const g = parseGithubInput(input)
  if (!g) throw new Error('GitHub 输入格式无法识别：' + input)

  const branches = g.branch ? [g.branch] : ['main', 'master']

  if (g.path) return installGithubTheme(g, branches, g.path)
  const root = await downloadGithubTheme(g, branches, '')
  if (root) return installTheme(root)
  const { branch, paths } = await discoverGithubThemes(g, branches)
  return installBatch(paths, path => installGithubTheme(g, [branch], path), path => path)
}

async function installGithubTheme(g, branches, path) {
  const pack = await downloadGithubTheme(g, branches, path)
  if (!pack) throw new Error('未找到主题文件：' + path)
  return installTheme(pack)
}

/** 文件、目录和主题库预览共用同一解析流程。 */
async function downloadGithubTheme(g, branches, path) {
  const prefix = path ? path + '/' : ''
  const files = /\.(json|css)$/i.test(path) ? [path] : ['theme.json', 'theme.css', 'style.css'].map(f => prefix + f)
  for (const file of files) {
    const result = await fetchFromBranches(g, file, branches)
    if (!result) continue
    const { text, branch } = result
    const sourceLabel = 'github:' + g.owner + '/' + g.repo + '@' + branch + '/' + (path || file)
    if (/\.json$/i.test(file)) {
      const manifest = JSON.parse(text)
      const entry = file.replace(/[^/]*$/, '') + (manifest.main || 'style.css')
      const url = rawUrl(g, entry, branch)
      const rawCss = await inlineCssAssets(await fetchText(url), url)
      return { rawCss, manifest, sourceLabel }
    }
    return { rawCss: await inlineCssAssets(text, rawUrl(g, file, branch)), sourceLabel }
  }
  return null
}

/** 树接口只获取目录名，点选时再下载该主题，避免一次发出数十个并发请求。 */
async function discoverGithubThemes(g, branches) {
  for (const branch of branches) {
    const api = 'https://api.github.com/repos/' + g.owner + '/' + g.repo
    const ref = encodeURIComponent(branch)
    let result = await fetchTextWithStatus(api + '/git/trees/' + ref + '?recursive=1')
    if (result.status === 403 || result.status === 429) throw new Error('GitHub 限流或无权访问，请稍后重试或导入本地主题库')
    if (result.text != null) {
      const { tree } = JSON.parse(result.text)
      const paths = new Set()
      for (const node of tree || []) {
        const match = node.type === 'blob' && node.path.match(/^([^.\/][^/]*)\/(?:theme\.json|theme\.css|style\.css)$/i)
        if (match && validId(match[1])) paths.add(match[1])
      }
      if (paths.size) return { branch, paths: [...paths].sort() }
      continue
    }
    // 兼容只提供 Contents API 的镜像，逐目录确认，避免把无关目录当作主题。
    result = await fetchTextWithStatus(api + '/contents/?ref=' + ref)
    if (result.status === 404) continue
    if (result.text == null) throw new Error('GitHub 目录读取失败：' + result.error)
    const paths = []
    for (const item of JSON.parse(result.text)) {
      if (item.type !== 'dir' || !validId(item.name) || item.name.startsWith('.')) continue
      const child = await fetchTextWithStatus(api + '/contents/' + encodeURIComponent(item.name) + '?ref=' + ref)
      if (child.text == null) throw new Error('GitHub 子目录读取失败：' + child.error)
      if (JSON.parse(child.text).some(f => /^(theme\.json|theme\.css|style\.css)$/i.test(f.name))) paths.push(item.name)
    }
    if (paths.length) return { branch, paths }
  }
  throw new Error('仓库中没有找到主题，请检查分支或输入 owner/repo/主题目录')
}

async function copyThemeAssets(css, sourceDir, destDir, previousAssets) {
  for (const rel of cssAssets(css).keys()) {
    const src = joinPath(sourceDir, rel)
    const dest = joinPath(destDir, rel)
    if (src === dest) continue
    if (!(await pathExists(src))) {
      console.warn('[主题管理器] 本地主题缺少资源', rel)
      continue
    }
    if (await pathExists(dest)) previousAssets.set(dest, await CTX.readFileBinary(dest))
    await ensureDir(dirname(dest))
    await CTX.writeFileBinary(dest, await CTX.readFileBinary(src))
  }
}

async function readLocalPack(file) {
  let manifest
  let path = file
  if (/\.json$/i.test(file)) {
    manifest = JSON.parse(await readText(file))
    path = joinPath(dirname(file), relativeFile(manifest.main || 'style.css'))
  }
  if (!/\.css$/i.test(path) || !(await pathExists(path))) throw new Error('找不到样式文件：' + path)
  const rawCss = await readText(path)
  if (!manifest) {
    const meta = parseCssMeta(rawCss)
    const name = basename(path).replace(/\.css$/i, '')
    manifest = { name: meta.name || name, id: meta.id || slugify(name) }
  }
  return { rawCss, manifest, sourceLabel: 'local:' + file, sourceDir: dirname(path) }
}

async function installFromLocal(absPath) {
  if (!absPath || !(await pathExists(absPath))) throw new Error('路径不存在：' + absPath)
  if (await detectDirectory(absPath)) return installFromLocalDir(absPath)
  return installTheme(await readLocalPack(absPath))
}

// 从目录安装主题（支持单主题目录和包含多个主题的目录）
async function installFromLocalDir(dirPath) {
  // 1) 优先查找固定入口文件
  const fixedCandidates = ['theme.json', 'theme.css', 'style.css']
  for (const name of fixedCandidates) {
    const p = joinPath(dirPath, name)
    if (await pathExists(p)) {
      return await installFromLocal(p)
    }
  }

  // 2) 尝试列出目录内容，查找所有 .css 文件和含 theme.json 的子目录
  const entries = await listDirEntries(dirPath)

  if (entries && entries.length > 0) {
    const cssFiles = []
    const themeDirs = []

    for (const entry of entries) {
      const fullPath = joinPath(dirPath, entry.name || entry)
      const name = entry.name || entry

      // 检查是否为 .css 文件
      if (/\.css$/i.test(name)) {
        cssFiles.push(fullPath)
      }
      // 检查子目录是否含 theme.json
      if (entry.isDirectory || entry.isDir || (!name.includes('.') && name !== '.' && name !== '..')) {
        const subJson = joinPath(fullPath, 'theme.json')
        if (await pathExists(subJson)) {
          themeDirs.push(fullPath)
        } else {
          // 也检查子目录中的 css
          for (const fallback of ['theme.css', 'style.css']) {
            if (await pathExists(joinPath(fullPath, fallback))) {
              themeDirs.push(fullPath)
              break
            }
          }
        }
      }
    }

    const allThemes = [...themeDirs, ...cssFiles]

    if (allThemes.length === 0) {
      throw new Error('目录中未找到任何主题文件（.css 或含 theme.json 的子目录）')
    }

    if (allThemes.length === 1) {
      return await installFromLocal(allThemes[0])
    }

    return installBatch(allThemes, installFromLocal, basename)
  }

  // 3) 无法列目录时，尝试常见文件名模式
  const guessNames = ['index.css', 'main.css', basename(dirPath) + '.css']
  for (const name of guessNames) {
    const p = joinPath(dirPath, name)
    if (await pathExists(p)) {
      return await installFromLocal(p)
    }
  }

  throw new Error('目录中未找到主题文件。请确保目录内有 theme.json、*.css 文件或含主题的子目录')
}

// 尝试列出目录内容（best-effort，依赖 Tauri 原生命令）
async function listDirEntries(dirPath) {
  // Tauri v2 fs plugin
  try {
    const entries = await CTX.invoke('plugin:fs|read_dir', { path: dirPath })
    if (Array.isArray(entries)) return entries
  } catch (e) {
    console.warn('[theme] listDirEntries plugin:fs|read_dir failed:', dirPath, e)
  }
  // Tauri v1 style
  try {
    const entries = await CTX.invoke('plugin:fs|readDir', { dir: dirPath, recursive: false })
    if (Array.isArray(entries)) return entries
  } catch (e) {
    console.warn('[theme] listDirEntries plugin:fs|readDir failed:', e)
  }
  // flymd 自有命令
  try {
    const entries = await CTX.invoke('flymd_read_dir', { path: dirPath })
    if (Array.isArray(entries)) return entries
  } catch (e) {
    console.warn('[theme] listDirEntries flymd_read_dir failed:', e)
  }
  return null
}

// 判断路径是否为目录（通过尝试读取子文件来推断）
async function detectDirectory(absPath) {
  // 如果路径有明确的文件扩展名，认为是文件
  const ext = basename(absPath).split('.').pop()
  if (/^(css|json|txt|md)$/i.test(ext) && basename(absPath).includes('.')) return false
  // 尝试在路径下查找 theme.json 或 style.css 来判断是否为目录
  for (const name of ['theme.json', 'theme.css', 'style.css']) {
    if (await pathExists(joinPath(absPath, name))) return true
  }
  // 兜底：尝试 invoke 判断
  try {
    const meta = await CTX.invoke('plugin:fs|metadata', { path: absPath })
    if (meta && meta.isDir) return true
    if (meta && meta.isFile) return false
  } catch {}
  // 如果路径末尾没有扩展名，倾向于认为是目录
  if (!basename(absPath).includes('.')) return true
  return false
}


// ============================================================
// 原生文件/目录选择器（best-effort）
// ============================================================

async function pickThemePath(directory) {
  const options = { multiple: false, directory }
  if (!directory) options.filters = [{ name: '主题文件', extensions: ['css', 'json'] }]
  const result = await CTX.invoke('plugin:dialog|open', { options })
  const entry = Array.isArray(result) ? result[0] : result
  return typeof entry === 'string' ? entry : entry?.path
}

async function openFolder(path) {
  await ensureDir(path)
  if (!(await revealInExplorer(path))) CTX.ui.notice('主题目录：' + path, 'ok', 4500)
}

// ============================================================
// 顶栏菜单
// ============================================================

const DEFAULT_LABEL = 'FlyMD 默认'
let themeItems = []

function updateMenu(idx) {
  themeItems = [null, ...Object.keys(idx).sort()].map(id => {
    const name = id ? idx[id].name || id : DEFAULT_LABEL
    return {
      id,
      // 宿主将 label 和 note 拼进 innerHTML，第三方元数据只能按纯文本展示。
      label: escHtml(name),
      get note() { return id === cachedCurrentId ? '✓' : '' },
      async onClick() {
        try {
          await applyThemeById(id)
          CTX?.ui.notice('已应用：' + name, 'ok')
        } catch (error) {
          CTX?.ui.notice('切换失败：' + error.message, 'err')
        }
      },
    }
  })
  menuChildren.splice(0, menuChildren.length,
    { label: '管理主题…', onClick: () => openSettings(CTX) },
    { label: '自定义主题…', onClick: () => renderSettingsPanel('custom') },
    { label: '浏览主题库…', onClick: () => renderSettingsPanel('library') },
    { type: 'divider' },
    ...themeItems,
    { type: 'divider' },
    { label: '来自 URL…', onClick: () => renderSettingsPanel('url') },
    { label: '来自 GitHub…', onClick: () => renderSettingsPanel('github') },
    { label: '来自本地目录/文件…', onClick: () => renderSettingsPanel('local') },
    { label: '打开主题目录', onClick: () => openFolder(THEMES_ROOT).catch(e => CTX.ui.notice(e.message, 'err')) }
  )
}

/** 仅监听宿主在 body 直属层插入的菜单，保留连续切换体验，不扫描编辑内容。 */
function startMenuObserver() {
  if (typeof MutationObserver === 'undefined') return
  menuObserver = new MutationObserver(records => {
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (node.id !== 'plugin-dropdown-overlay') continue
        const buttons = node.querySelectorAll('button.plugin-menu-item')
        const first = [...buttons].find(button => button.firstChild?.textContent === '管理主题…')
        if (!first) continue
        const items = first.parentElement.querySelectorAll(':scope > button.plugin-menu-item')
        if (items[3]?.firstChild?.textContent !== DEFAULT_LABEL) continue
        themeItems.forEach((item, index) => {
          const button = items[3 + index]
          if (!button) return
          button.dataset.fmtmId = item.id || ''
          button.addEventListener('click', event => {
            event.stopPropagation()
            void item.onClick()
          })
        })
      }
    }
  })
  menuObserver.observe(document.body, { childList: true })
}

function refreshMenuChecks() {
  for (const button of document.querySelectorAll('#plugin-dropdown-overlay [data-fmtm-id]')) {
    button.querySelector('.plugin-menu-note')?.remove()
    if (button.dataset.fmtmId === (cachedCurrentId || '')) {
      const mark = document.createElement('span')
      mark.className = 'plugin-menu-note'
      mark.textContent = '✓'
      button.appendChild(mark)
    }
  }
}

function escHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;')
}

// ============================================================
// 自定义主题与设置面板
// ============================================================

/** 预览与宿主共用选择器。只在用户改过的区域覆盖，避免影响其它模式和浮层。 */
const CONTENT = '.container :is(.preview, .ProseMirror)'
const AREAS = {
  read: { label: '阅读区', target: '.container:not(.wysiwyg-v2) .preview', clear: '.preview-body' },
  edit: { label: '源码编辑区', target: '.container .editor', border: '光标' },
  gutter: { label: '源码行号', target: '.container .editor-gutter', border: '当前行',
    clear: ':is(.editor-line-numbers, .editor-line-number)' },
  wysiwyg: { label: '所见即所得', target: '.container.wysiwyg-v2 #md-wysiwyg-root', clear: '.ProseMirror', border: '光标' },
  ribbon: { label: '左侧工具栏', target: '.ribbon', text: ':is(.ribbon-btn, .ribbon-lib-btn)' },
  side: { label: '文件侧栏', target: '.library', text: ':is(.lib-node, .lib-name, .lib-ico, .lib-header, .lib-header *)',
    clear: ':is(.lib-header, .lib-vault-row, .lib-actions, .lib-tree, .lib-node:not(.selected):not(:hover), .lib-name, .lib-ico)' },
  selected: { label: '选中的文件', target: '.library .lib-node.selected', text: ':is(.lib-name, .lib-ico)' },
  outline: { label: '文档大纲', target: '.lib-outline', text: ':is(.ol-item, .ol-tg)' },
  tabs: { label: '顶部标签栏', target: ':is(.tabbar-row, .titlebar, .menubar)', text: ':is(.filename, .tabbar-tab, .tabbar-new-btn, .window-btn)' },
  tab: { label: '当前标签', target: '.tabbar-row .tabbar-tab.active', text: '.tabbar-tab-name' },
  status: { label: '状态栏', target: ':is(.statusbar, .status-zoom, .wysiwyg-status)', text: ':is(span, button)' },
  ...Object.fromEntries(Array.from({ length: 6 }, (_, i) => [
    'h' + (i + 1), { label: '标题 H' + (i + 1), target: CONTENT + ' h' + (i + 1), text: 'span' },
  ])),
  link: { label: '链接', target: CONTENT + ' a', text: 'span' },
  bold: { label: '加粗文字', target: CONTENT + ' strong', text: 'span' },
  quote: { label: '引用块', target: CONTENT + ' blockquote', text: ':is(p, span)', border: '竖线' },
  inline: { label: '行内代码', target: CONTENT + ' :not(pre) > code', border: '边框' },
  code: { label: '代码块', target: CONTENT + ' pre', text: 'code', clear: 'code', border: '边框' },
  head: { label: '表头', target: CONTENT + ' th', text: ':is(p, span)', border: '边框' },
  cell: { label: '表格正文', target: CONTENT + ' td', text: ':is(p, span)', border: '边框' },
}
const MODES = { read: '阅读', edit: '源码', wysiwyg: '所见' }
const IMAGE_FITS = { cover: '铺满', contain: '完整显示', auto: '原尺寸', repeat: '平铺' }
const POSITIONS = {
  'left top': '左上', 'center top': '顶部', 'right top': '右上',
  'left center': '左侧', center: '居中', 'right center': '右侧',
  'left bottom': '左下', 'center bottom': '底部', 'right bottom': '右下',
}
const CUSTOM_MARKER = '/* @flymd-custom '
const BASE_MARKER = '/* flymd-theme-base */'
const HEX = /^#[\da-f]{6}$/i
const RASTER = /^data:image\/(?:png|jpeg|webp|avif);base64,[a-z\d+/]+=*$/i

function rgb(hex) {
  return [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16))
}

function contrast(bg, fg) {
  const luminance = hex => {
    const [r, g, b] = rgb(hex).map(value => {
      const c = value / 255
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
    })
    return 0.2126 * r + 0.7152 * g + 0.0722 * b
  }
  const a = luminance(bg)
  const b = luminance(fg)
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
}

/** 背景图由独立变量承载。实时调整只重绘小段规则，不反复解析大图。 */
function customRules(areas) {
  const rules = []
  for (const [key, area] of Object.entries(AREAS)) {
    const values = areas[key]
    if (!values) continue
    const { bg, fg, border, image, fit, position, opacity } = values
    const target = 'body #app ' + area.target
    const declarations = []
    if (bg || image) {
      if (bg) {
        declarations.push('background-color:' + bg)
        if (key === 'edit') rules.push('#app .container { --bg:' + bg + ' !important; }')
        if (key === 'read') declarations.push('--preview-bg:' + bg)
        if (key === 'wysiwyg') rules.push('#app .container.wysiwyg-v2 { --wysiwyg-bg:' + bg + ' !important; }')
      }
      if (image) {
        const tint = `rgba(${rgb(bg || '#ffffff').join(',')},${(100 - opacity) / 100})`
        declarations.push(`background-image:linear-gradient(${tint},${tint}),var(--fmtm-image-${key})`)
        declarations.push('background-position:' + position, 'background-size:auto,' + (fit === 'repeat' ? 'auto' : fit))
        declarations.push('background-repeat:no-repeat,' + (fit === 'repeat' ? 'repeat' : 'no-repeat'))
      } else {
        declarations.push('background-image:none')
      }
      if (area.clear) rules.push(`${target} ${area.clear} { background:transparent !important; }`)
    }
    if (fg) {
      declarations.push('color:' + fg)
      const text = area.text || (key === 'read' || key === 'wysiwyg'
        ? ':is(.preview-body, .ProseMirror, p, li, p > span, li > span)' : '')
      if (text) rules.push(`${target} ${text} { color:${fg} !important; }`)
    }
    if (border && key === 'gutter') {
      rules.push(`${target} .editor-line-number.active { color:${border} !important; }`)
    } else if (border && area.border) {
      const property = area.border === '光标' ? 'caret-color' : (key === 'quote' ? 'border-left-color' : 'border-color')
      declarations.push(property + ':' + border)
    }
    if (declarations.length) rules.push(`${target} { ${declarations.join(' !important; ')} !important; }`)
  }
  return rules.join('\n')
}

function imageRules(areas) {
  const images = []
  const seen = new Map()
  // 同步三种模式时共用图片变量，避免图片体积随模式数量增加。
  for (const [key, { image }] of Object.entries(areas)) {
    if (!image) continue
    const original = seen.get(image)
    if (original) {
      images.push(`  --fmtm-image-${key}:var(--fmtm-image-${original});`)
    } else {
      seen.set(image, key)
      images.push(`  --fmtm-image-${key}:url("${image}");`)
    }
  }
  return images.length ? '#app {\n' + images.join('\n') + '\n}\n' : ''
}

/** 只生成标准 CSS 包。可编辑参数存在注释里，图片在 CSS 变量中只保存一份。 */
function makeCustomCss(baseCss, baseName, areas) {
  const settings = JSON.stringify({ baseName, areas }, (key, value) => key === 'image' ? undefined : value)
  const marker = CUSTOM_MARKER + settings.replace(/\*/g, '\\u002a') + ' */'
  return BASE_MARKER + '\n' + baseCss.trimEnd() + '\n\n' + marker + '\n' + imageRules(areas) + customRules(areas) + '\n'
}

/** 再次编辑时按白名单还原数据，外部主题不能通过注释注入任意选择器或属性。 */
function parseCustomCss(css) {
  const start = css.lastIndexOf(CUSTOM_MARKER)
  if (start === -1) return null
  const end = css.indexOf(' */', start)
  if (end < 0 || end - start > 16384) return null
  try {
    const raw = JSON.parse(css.slice(start + CUSTOM_MARKER.length, end))
    if (!raw?.areas || typeof raw.baseName !== 'string') return null
    const areas = {}
    const images = new Map()
    const imagePattern = /--fmtm-image-(\w+):(?:url\("([^"]+)"\)|var\(--fmtm-image-(\w+)\));/g
    for (const [, key, data, ref] of css.slice(end).matchAll(imagePattern)) {
      if (data && RASTER.test(data)) images.set(key, data)
      else if (ref && images.has(ref)) images.set(key, images.get(ref))
    }
    for (const key of Object.keys(AREAS)) {
      const data = raw.areas[key]
      if (!data || typeof data !== 'object') continue
      const values = {}
      for (const field of ['bg', 'fg', 'border']) {
        if (typeof data[field] === 'string' && HEX.test(data[field])) values[field] = data[field]
      }
      if (images.has(key)) {
        values.image = images.get(key)
        values.opacity = Number.isFinite(data.opacity) ? Math.max(0, Math.min(100, data.opacity)) : 40
        values.fit = typeof data.fit === 'string' && Object.hasOwn(IMAGE_FITS, data.fit) ? data.fit : 'cover'
        const pos = data.position
        values.position = typeof pos === 'string' && Object.hasOwn(POSITIONS, pos) ? pos : 'center'
      }
      if (Object.keys(values).length) areas[key] = values
    }
    return { baseCss: css.slice(0, start).split(BASE_MARKER).pop().trim(), baseName: raw.baseName, areas }
  } catch (error) {
    console.warn('[主题管理器] 自定义参数无效，将作为普通主题打开', error)
    return null
  }
}

/** 图片只在本地解码。限制原始尺寸，对大图等比缩小，保留小图的透明通道。 */
async function readBackground(file) {
  if (!/^image\/(png|jpeg|webp|avif)$/i.test(file.type)) throw new Error('请选择 PNG、JPG、WebP 或 AVIF 图片')
  if (file.size > 12 * 1024 * 1024) throw new Error('图片超过 12 MB，请压缩后重试')
  const url = URL.createObjectURL(file)
  try {
    const img = new Image()
    img.src = url
    try {
      await img.decode()
    } catch {
      throw new Error('无法解码图片，请检查文件是否损坏或更换图片格式')
    }
    const ratio = Math.min(1, 2560 / Math.max(img.naturalWidth, img.naturalHeight))
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(img.naturalWidth * ratio))
    canvas.height = Math.max(1, Math.round(img.naturalHeight * ratio))
    canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height)
    const result = canvas.toDataURL('image/webp', 0.9)
    if (!RASTER.test(result)) throw new Error('无法处理这张图片，请换一张')
    return result
  } finally {
    URL.revokeObjectURL(url)
  }
}

/** 小窗只绘制固定示例，隔离草稿样式，不读取用户笔记，也不在预览时请求远端资源。 */
const PREVIEW_HTML = `<!doctype html><html lang="zh-CN"><head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; font-src data: blob:">
<style>
* { box-sizing:border-box }
:root { --bg:#fff; --fg:#233444; --muted:#677785; --border:#dce4e9; --accent:#176981; --accent-light:#1b7d8d18;
  --preview-bg:#fff; --wysiwyg-bg:#f3f6fb; --code-bg:#eef3f6; --chrome-bg:#edf2f5; --chrome-panel-bg:#f5f8fa }
body.dark-mode { --bg:#14181d; --fg:#e5e7eb; --muted:#a1adb8; --border:#353f49; --accent:#76cbd2;
  --preview-bg:#12161b; --wysiwyg-bg:#151a20; --code-bg:#232e37; --chrome-bg:#1b232a; --chrome-panel-bg:#1a2127 }
html,body,#app { margin:0; height:100%; overflow:hidden; color:var(--fg); font:12px/1.7 "Segoe UI","Microsoft YaHei",sans-serif }
#app { display:grid; grid-template-columns:34px 1fr; grid-template-rows:minmax(0,1fr); background:var(--bg) }
.ribbon { grid-row:1; display:flex; align-items:center; flex-direction:column; gap:15px; padding:12px 0;
  background:var(--chrome-bg); color:var(--muted); border-right:1px solid var(--border) }
.ribbon-btn { display:flex; align-items:center; justify-content:center; width:24px; height:24px; border-radius:5px }
.ribbon-btn:first-child { background:var(--accent-light); color:var(--accent) }
.ribbon-btn:last-child { margin-top:auto }
svg { width:16px; height:16px; stroke:currentColor; stroke-width:1.65; stroke-linecap:round; stroke-linejoin:round; fill:none }
.main-content { display:grid; grid-template-rows:34px minmax(0,1fr); min-width:0; min-height:0 }
.tabbar-row { display:flex; gap:12px; align-items:center; padding:0 12px 0 6px; font-size:11px;
  background:var(--chrome-bg); color:var(--muted); border-bottom:1px solid var(--border); white-space:nowrap }
.tabbar-tab.active { padding:3px 10px; background:var(--bg); color:var(--fg); border-radius:5px; box-shadow:0 1px 3px #233f5318 }
.tabbar-new-btn { margin-left:auto }
.container { position:relative; display:grid; min-width:0; min-height:0; grid-template-columns:clamp(85px,22%,134px) 1fr;
  grid-template-rows:minmax(0,1fr);
  background:var(--bg); color:var(--fg) }
.library { background:var(--chrome-panel-bg); border-right:1px solid var(--border); padding:11px 6px; overflow:auto; font-size:11px }
.library,.preview,.editor,#md-wysiwyg-root { scrollbar-width:thin; scrollbar-color:color-mix(in srgb,var(--fg) 25%,transparent) transparent }
.lib-header { padding:0 6px 9px; font-weight:650 }
.lib-node,.ol-item { display:flex; align-items:center; gap:5px; padding:4px 6px; border-radius:4px; white-space:nowrap }
.lib-node svg { width:12px; height:12px }
.lib-node.selected { background:var(--accent-light); color:var(--accent) }
.lib-outline { margin:16px -6px 0; padding:10px 6px 22px; border-top:1px solid var(--border) }
.lib-outline b { padding:0 6px }
.ol-item { font-size:10px }
.ol-item + .ol-item { padding-left:15px }
.preview,.editor,#md-wysiwyg-root { overflow:auto; min-width:0; height:100% }
.editor-shell { min-width:0; min-height:0; overflow:auto; scrollbar-width:thin; display:grid;
  grid-template-columns:32px minmax(0,1fr); font:12px/23px Consolas,monospace }
.editor-gutter { background:var(--bg); color:color-mix(in srgb,var(--fg) 72%,var(--bg));
  padding:14px 7px 28px 0; text-align:right; font-size:11px; user-select:none }
.editor-line-number.active { color:var(--fg); font-weight:700 }
.editor-shell .editor { height:auto; padding:14px 10px 28px; background:var(--bg); color:var(--fg); white-space:pre }
.preview { background:var(--preview-bg) }
#md-wysiwyg-root { background:var(--wysiwyg-bg) }
.preview-body,.ProseMirror { min-height:100%; padding:18px clamp(12px,4.8%,32px) 24px; font-family:var(--font-body,inherit) }
h1 { font-size:21px; line-height:1.45; margin:0 0 12px; font-weight:680; border-bottom:1px solid var(--border); padding-bottom:8px }
h2 { font-size:15px; margin:14px 0 5px }
h3,h4,h5,h6 { font-size:13px; margin:8px 0 }
p { margin:8px 0 }
a { color:var(--accent); text-decoration:underline; text-underline-offset:3px }
blockquote { margin:12px 0; border-left:3px solid var(--accent); background:var(--accent-light); padding:8px 11px }
pre,code { font:11px/1.7 Consolas,monospace; border-radius:4px }
pre { background:var(--code-bg); color:var(--code-fg,inherit); margin:10px 0; padding:10px; border:1px solid var(--code-border,var(--border)) }
:not(pre)>code { padding:2px 4px; background:var(--code-bg) }
.hljs-keyword { color:var(--c-key,var(--accent)) }
.hljs-string { color:var(--c-str,inherit) }
table { border-collapse:collapse; width:100%; font-size:11px }
th,td { padding:4px 7px; text-align:left; border:1px solid var(--table-border,var(--border)) }
th { background:var(--table-header-bg,var(--code-bg)); color:var(--table-header-fg,inherit) }
.statusbar { position:absolute; right:10px; bottom:10px; background:var(--bg); color:var(--muted);
  border:1px solid var(--border); padding:2px 8px; border-radius:4px; font-size:10px }
[hidden] { display:none !important }
[data-pick] [data-area] { cursor:crosshair }
[data-pick] [data-area]:hover:not(:has([data-area]:hover)) { outline:2px dashed #1aafa1 !important; outline-offset:-2px }
@media(max-width:380px) {
  #app { grid-template-columns:26px 1fr }
  .container { grid-template-columns:78px 1fr }
  .lib-node svg,.tabbar-row .extra { display:none }
  .library { font-size:10px }
  h1 { font-size:17px }
}
</style><style id="base"></style><style id="images"></style><style id="changes"></style>
</head><body>
<div id="app">
  <aside class="ribbon" data-area="ribbon">
    <span class="ribbon-btn"><svg viewBox="0 0 24 24"><path d="M3 5h7l2 3h9v12H3zM3 11h18"/></svg></span>
    <span class="ribbon-btn"><svg viewBox="0 0 24 24"><path d="M5 3h10l4 4v14H5zM9 11h6m-6 4h5"/></svg></span>
    <span class="ribbon-btn"><svg viewBox="0 0 24 24"><circle cx="10" cy="10" r="6"/><path d="m15 15 5 5"/></svg></span>
    <span class="ribbon-btn"><svg viewBox="0 0 24 24"><path d="M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z"/></svg></span>
    <span class="ribbon-btn"><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="4"/><circle cx="12" cy="12" r="9"/></svg></span>
  </aside>
  <main class="main-content">
    <div class="tabbar-row" data-area="tabs">
      <span class="tabbar-tab active" data-area="tab"><span class="tabbar-tab-name">湖畔手记.md</span>　×</span>
      <span class="tabbar-tab extra">灵感清单.md</span><span class="tabbar-new-btn">＋</span><span>—　□　×</span>
    </div>
    <div class="container">
      <aside class="library" data-area="side">
        <div class="lib-header">我的笔记 ⌄</div>
        <div class="lib-node">⌄&nbsp; 旅行日记</div>
        <div class="lib-node selected" data-area="selected"><svg viewBox="0 0 24 24"><path d="M5 3h10l4 4v14H5zM9 11h6m-6 4h5"/></svg><span class="lib-name">湖畔手记</span></div>
        <div class="lib-node"><span class="lib-name">　山间小路</span></div>
        <div class="lib-node">›&nbsp; 灵感清单</div><div class="lib-node">›&nbsp; 读书摘录</div>
        <div class="lib-outline" data-area="outline"><b>大纲</b>
          <div class="ol-item">湖畔手记</div><div class="ol-item">今日路线</div><div class="ol-item">沿途记录</div>
        </div>
      </aside>
      <div id="sample" class="preview" data-area="read">
        <article class="preview-body">
          <h1 data-area="h1">湖畔手记</h1>
          <p>清晨六点，<strong data-area="bold">薄雾</strong>刚刚散开。沿着<a data-area="link">湖边的小径</a>往北走，水面映出了远山。</p>
          <blockquote data-area="quote">坐在石阶上，等第一班渡船。</blockquote>
          <h2 data-area="h2">今日路线</h2>
          <p>在地图上用 <code data-area="inline">#徒步</code> 标记喜欢的地方。</p>
          <pre data-area="code"><code class="hljs"><span class="hljs-keyword">const</span> place = <span class="hljs-string">"北岸码头"</span></code></pre>
          <table><thead><tr><th data-area="head">时间</th><th data-area="head">沿途记录</th></tr></thead>
          <tbody><tr><td data-area="cell">06:20</td><td data-area="cell">晨雾与白鹭</td></tr></tbody></table>
          <h3 data-area="h3">沿途记录</h3><h4 data-area="h4">北岸的老渡口</h4>
          <h5 data-area="h5">随身物品</h5><h6 data-area="h6">手记附录</h6>
        </article>
      </div>
      <div class="editor-shell" hidden>
        <div class="editor-gutter" data-area="gutter"></div>
        <div class="editor" id="editor" data-area="edit"># 湖畔手记

清晨六点，**薄雾**刚刚散开。
沿着[湖边的小径](./湖畔.md)往北走，
水面映出了远山。

> 坐在石阶上，等第一班渡船。

## 今日路线

在地图上用 &#96;#徒步&#96; 标记喜欢的地方。

&#96;&#96;&#96;js
const place = "北岸码头"
&#96;&#96;&#96;</div>
      </div>
      <div class="statusbar" data-area="status" hidden>行 1　列 1　·　86 字</div>
    </div>
  </main>
</div><canvas id="swatch" width="1" height="1" hidden></canvas></body></html>`

function showMode(doc, mode) {
  const container = doc.querySelector('.container')
  const content = doc.querySelector('article').parentElement
  container.classList.toggle('wysiwyg-v2', mode === 'wysiwyg')
  content.hidden = mode === 'edit'
  content.className = mode === 'wysiwyg' ? '' : 'preview'
  content.id = mode === 'wysiwyg' ? 'md-wysiwyg-root' : 'preview'
  content.dataset.area = mode === 'wysiwyg' ? 'wysiwyg' : 'read'
  content.firstElementChild.className = mode === 'wysiwyg' ? 'ProseMirror' : 'preview-body'
  doc.querySelector('.editor-shell').hidden = mode !== 'edit'
  doc.querySelector('.statusbar').hidden = mode !== 'edit'
}

// 设置面板放在 Shadow DOM 内，防止正在使用的主题改写输入框和按钮。
const PANEL_CSS = `
/* FlyMD 的公告层为 999999，设置弹窗必须盖住公告，保证底部按钮可以点击。 */
:host { all:initial; position:fixed; inset:0; z-index:1000000; color-scheme:light;
  --paper:#fff; --panel:#f1f5f6; --ink:#1d333f; --muted:#5c7080; --line:#d8e2e6;
  --primary:#096e68; --tint:#e2f3ef; --danger:#b8423d; --hover:#edf2f4;
  font:14px/1.5 "Segoe UI","Microsoft YaHei",system-ui,sans-serif; color:var(--ink); -webkit-app-region:no-drag }
:host([data-dark]) { color-scheme:dark; --paper:#1c2730; --panel:#131d24; --ink:#e4eeef; --muted:#a2b7c1;
  --line:#35454f; --primary:#67d4c5; --tint:#163e3d; --danger:#ff978d; --hover:#2a3943 }
* { box-sizing:border-box }
[hidden] { display:none !important }
button,input,select { font:inherit; color:inherit; min-width:0; border:1px solid var(--line); background:var(--paper);
  border-radius:7px; padding:7px 11px; line-height:20px }
button,select,input[type=color],input[type=range] { cursor:pointer }
button { display:inline-flex; align-items:center; justify-content:center; gap:6px; flex-shrink:0; font-size:13px; font-weight:550 }
button:hover:not(:disabled) { background:var(--hover); border-color:var(--muted) }
button:disabled { opacity:.48; cursor:default }
button.primary { color:var(--paper); border-color:var(--primary); background:var(--primary); min-width:100px }
button.primary:hover:not(:disabled) { background:var(--primary); border-color:var(--primary); filter:brightness(1.12) }
button.flat { border:1px solid transparent; background:none; color:var(--muted); padding:5px 8px }
button.flat:hover:not(:disabled) { border-color:transparent; color:var(--ink) }
button.danger { color:var(--danger) }
:focus-visible { outline:2px solid var(--primary); outline-offset:2px }
.dialog:focus { outline:none }
input,select { width:100%; font-size:13px }
input::placeholder { color:var(--muted) }
[aria-invalid=true] { border-color:var(--danger) }
svg { width:16px; height:16px; flex:none; fill:none; stroke:currentColor; stroke-width:1.7; stroke-linecap:round; stroke-linejoin:round }
h2,h3,p { margin:0 }
h2 { font-size:17px; font-weight:660; letter-spacing:.02em }
h3 { font-size:15px }
small,.small { color:var(--muted); font-size:12px; line-height:1.65 }
.mask { position:fixed; inset:0; display:grid; place-items:center; background:rgba(11,29,41,.42); backdrop-filter:blur(3px) }
.dialog { width:min(1056px,96vw); height:min(720px,94vh); background:var(--paper); border:1px solid var(--line);
  border-radius:16px; box-shadow:0 24px 90px #0d263b40; display:grid; grid-template-rows:auto minmax(0,1fr) auto; overflow:hidden }
header,footer,.row,.tools,.segments,nav { display:flex; align-items:center; gap:8px; min-width:0 }
header { padding:0 20px; gap:12px; border-bottom:1px solid var(--line); min-height:62px }
.logo { width:30px; height:30px; flex:none }
nav { align-self:stretch; margin-left:26px; gap:12px }
nav button { border:0; border-radius:0; position:relative; height:100%; padding:0 12px; color:var(--muted); background:none; font-size:14px }
nav button:hover:not(:disabled) { background:none; color:var(--primary) }
nav button[aria-pressed=true] { color:var(--primary); font-weight:650 }
nav button[aria-pressed=true]::after { content:""; background:currentColor; height:3px; position:absolute; inset:auto 8px 0; border-radius:3px 3px 0 0 }
#close { margin-left:auto; padding:8px }
#close svg { width:19px; height:19px }
.layout { display:grid; grid-template-columns:34% minmax(0,1fr); min-height:0 }
.pane { display:flex; flex-direction:column; min-height:0; overflow:auto; border-right:1px solid var(--line) }
.section { padding:20px 22px; display:flex; flex-direction:column; gap:15px }
.section small,.meta,.summary,.empty { overflow-wrap:anywhere }
.between,.tools { justify-content:space-between }
#browse { min-height:0; height:100%; display:flex; flex-direction:column }
#browse .section { padding-bottom:12px; gap:12px }
.search { position:relative; display:flex; align-items:center; min-width:0; flex:1 }
#tone { width:auto; min-width:96px; padding:6px }
#category { flex:1; padding:6px 8px }
#filters { gap:7px }
#useLibrary { color:var(--primary); border-color:var(--line) }
.item .caption { color:var(--muted) }
.item .series { color:var(--primary); font-size:11px }
#browse .section { gap:9px }
.search svg { position:absolute; left:11px; color:var(--muted) }
.search input { padding-left:34px; background:var(--panel); border-color:transparent }
#list { padding:0 10px 12px; flex:1; min-height:80px; overflow:auto; scrollbar-width:thin }
.item { width:100%; display:flex; gap:12px; text-align:left; justify-content:flex-start; border:1px solid transparent;
  border-radius:9px; padding:10px 11px; background:transparent; margin:0 0 3px }
.item:hover:not(:disabled) { border-color:transparent }
.item[aria-pressed=true] { background:var(--tint); border-color:color-mix(in srgb,var(--primary) 35%,transparent) }
.item strong,.item small,.ellipsis { display:block; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; min-width:0 }
.item strong { font-size:14px; font-weight:600 }
.item small { margin-top:2px; font-size:11.5px; font-weight:400 }
.item svg { color:var(--primary); margin-left:auto }
.sample { flex:none; width:48px; height:42px; border-radius:7px; border:1px solid #879ba449; overflow:hidden;
  display:grid; place-items:center; font:600 20px Georgia,"Songti SC",serif; position:relative }
.sample::after { content:""; position:absolute; left:0; top:0; bottom:0; width:5px; background:var(--swatch) }
.empty { padding:24px 14px; text-align:center; color:var(--muted); font-size:13px }
.hint { display:flex; justify-content:space-between; gap:10px; align-items:center; padding:12px 20px;
  border-top:1px solid var(--line); margin-top:auto; font-size:12px; color:var(--muted) }
.hint button { color:var(--primary) }
.control { display:grid; gap:6px; font-size:13px; font-weight:550 }
.control input,.control select { font-weight:400 }
.group { display:grid; gap:10px; border-top:1px solid var(--line); padding-top:12px }
.color { display:grid; grid-template-columns:1fr 35px 95px 28px; align-items:center; gap:7px; font-size:13px }
input[type=color] { width:35px; height:33px; padding:2px; border-radius:7px }
input[type=color]::-webkit-color-swatch-wrapper { padding:0 }
input[type=color]::-webkit-color-swatch { border:0; border-radius:4px }
.hex { font:13px/19px Consolas,monospace; letter-spacing:.02em; padding:6px 9px }
.color button { padding:5px }
#imagePick { display:flex; width:100%; background:var(--panel); border:1px dashed var(--line); color:var(--muted); gap:9px; padding:12px 8px }
#imagePick:hover { color:var(--primary); border-color:var(--primary) }
#thumbnail { width:52px; height:38px; object-fit:cover; border-radius:4px }
input[type=range] { margin:0; accent-color:var(--primary); padding:0 }
#imageOptions { display:grid; gap:10px; font-size:12px }
#opacityValue { min-width:36px; text-align:right; font-variant-numeric:tabular-nums }
#edit { gap:13px }
#edit .flat { font-size:12px; padding:3px 5px }
#edit .group { gap:9px }
#contrast { font-variant-numeric:tabular-nums }
.warn { color:var(--danger) }
#preview { padding:20px 24px; min-height:0; display:grid; grid-template-rows:auto minmax(0,1fr) auto; gap:14px;
  background:var(--panel) }
#preview h3 { display:flex; align-items:center; gap:8px; font-size:14px }
#compare[aria-pressed=true] { color:var(--primary); background:var(--tint); border-color:var(--primary) }
#preview h3::before { content:""; width:7px; height:7px; border-radius:50%; background:var(--primary) }
.segments { padding:3px; border:1px solid var(--line); border-radius:9px; gap:2px; background:var(--paper) }
nav button:focus-visible { outline-offset:-5px; border-radius:9px }
.segments button { padding:4px 12px; border:0; font-size:12px; color:var(--muted); border-radius:5px; background:none }
.segments button[aria-pressed=true] { color:var(--primary); background:var(--tint) }
#sources button { flex:1; padding:4px }
.stage { position:relative; border-radius:10px; border:1px solid var(--line); overflow:hidden;
  box-shadow:0 5px 16px #1d3f4b0b,0 1px 2px #0f26350c; background:var(--paper) }
iframe { display:block; width:100%; height:100%; border:0; background:var(--paper) }
#loading { position:absolute; inset:0; display:grid; place-items:center; background:var(--paper); color:var(--muted) }
#info { min-height:53px; display:grid; gap:5px; align-content:center }
#info h3 { font-size:16px; display:block }
#info h3::before { display:none }
.summary { font-size:12px; color:var(--muted); overflow:auto; max-height:43px }
.chips { display:flex; gap:5px }
.chips i { width:20px; height:20px; border:1px solid #879ba44d; border-radius:50% }
footer { padding:13px 20px; gap:8px; border-top:1px solid var(--line); justify-content:flex-end; min-height:65px }
#feedback { flex:1; min-width:0; max-height:55px; overflow:auto; overflow-wrap:anywhere; font-size:12px; color:var(--muted) }
#feedback.warn { color:var(--danger) }
#actions { display:flex; align-items:center; gap:8px; flex-wrap:wrap; justify-content:flex-end }
#sources { display:flex }
#location { font-size:12px; overflow-wrap:anywhere; color:var(--muted) }
/* 适配桌面默认的 960×640 窗口，在选图后也能直接看到定位和透明度。 */
@media(min-width:721px) and (max-height:730px) {
  .dialog { height:96vh }
  header { min-height:50px }
  footer { min-height:54px; padding:8px 16px }
  .pane { scrollbar-width:thin }
  #preview { padding:12px 18px; gap:9px }
  #info { min-height:44px; gap:2px }
  #edit { padding:12px 16px; gap:8px }
  #edit .control { gap:3px }
  #edit .group { padding-top:8px; gap:6px }
  #edit select,#name { padding-block:5px }
  #edit #imagePick { padding:6px 8px }
  #edit #imageOptions { gap:6px }
}
@media(max-width:900px) {
  .layout { grid-template-columns:300px minmax(0,1fr) }
  .section,#preview { padding:14px }
  nav { margin-left:5px; gap:2px }
  nav button { padding:0 9px }
  footer { padding:10px 14px }
  #actions { gap:5px }
  #actions button { padding:6px 8px }
}
@media(max-width:720px) {
  .dialog { width:100vw; height:100dvh; border-radius:0; border:none }
  header { flex-wrap:wrap; padding:8px 14px 0; gap:0 9px; min-height:0 }
  .logo { width:24px; height:24px }
  h2 { font-size:15px }
  nav { flex-basis:100%; order:4; justify-content:space-between; height:40px; margin:0 }
  .layout { grid-template-columns:1fr; grid-template-rows:minmax(0,46%) minmax(0,1fr) }
  #preview { grid-row:1; grid-template-rows:auto minmax(0,1fr); gap:7px; padding:8px 12px 11px }
  #info { display:none }
  #preview .segments button { line-height:16px }
  .pane { grid-row:2; border:0 }
  #browse .section { padding:10px 14px; gap:6px }
  #browse .hint { padding:6px 12px }
  footer { flex-wrap:wrap; gap:6px }
  #feedback { flex-basis:100%; max-height:35px }
  #feedback:empty { display:none }
  #actions { width:100% }
  #actions button { font-size:12px; min-width:0; padding:6px 8px }
  #actions svg { display:none }
}
@media(max-width:420px) {
  #preview h3 { font-size:12px; gap:4px }
  #preview .segments button { padding-inline:7px }
  #compare { padding:4px; font-size:12px }
}
@media(max-height:530px) {
  header { min-height:38px }
  footer { padding:6px 12px; min-height:44px }
  #info { display:none }
  #preview { grid-template-rows:auto minmax(0,1fr); gap:6px; padding:8px }
}
`

const ICONS = {
  close: 'M6 6l12 12M6 18 18 6', search: 'M21 21l-5-5M18 10a8 8 0 1 1-16 0 8 8 0 1 1 16 0',
  check: 'M4 12l5 5L20 6', folder: 'M3 5h7l2 3h9v12H3zM3 11h18', add: 'M12 5v14M5 12h14',
  image: 'M3 4h18v16H3zM3 16l6-6 6 6 3-3 3 3M16 8h.01', reset: 'M3 10a9 9 0 1 1 2 8M3 4v6h6',
  edit: 'M4 20l4-1L21 6l-3-3L5 16zM14 7l3 3', upload: 'M12 16V3M7 8l5-5 5 5M4 15v5h16v-5',
  undo: 'M9 5 3 11l6 6M4 11h10a6 6 0 0 1 6 6v2', redo: 'm15 5 6 6-6 6m5-6H10a6 6 0 0 0-6 6v2',
  trash: 'M3 6h18M6 6l1 15h10l1-15M9 6V3h6v3M10 10v7M14 10v7',
}

function icon(name) {
  return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${ICONS[name]}"/></svg>`
}

function options(values) {
  return Object.entries(values).map(([key, label]) => `<option value="${escHtml(key)}">${escHtml(label)}</option>`).join('')
}

function segments(values, attr) {
  return Object.entries(values).map(([id, label]) => `<button data-${attr}="${id}">${label}</button>`).join('')
}

const PANEL_HTML = `
<style>${PANEL_CSS}</style>
<div class="mask">
  <section class="dialog" aria-labelledby="title" role="dialog" aria-modal="true">
    <header>
      <svg class="logo" viewBox="0 0 32 32" aria-hidden="true" stroke="none">
        <rect width="25" height="11" rx="3" x="4" y="17" fill="#df9555" stroke="none"/>
        <rect width="25" height="11" rx="3" x="4" y="17" transform="rotate(-38 9 22)" fill="#57b9aa" stroke="none"/>
        <rect width="11" height="26" rx="3" x="3" y="2" fill="#13726e" stroke="none"/>
        <circle cx="8.5" cy="22.5" r="2" fill="white" stroke="none"/>
      </svg>
      <h2 id="title">主题管理器</h2>
      <nav aria-label="主题功能">${segments({ installed: '已安装', library: '主题库', custom: '自定义', import: '导入' }, 'page')}</nav>
      <button class="flat" id="close" aria-label="关闭" title="关闭 (Esc)">${icon('close')}</button>
    </header>
    <div class="layout">
      <div class="pane">
        <div id="browse">
          <div class="section">
            <div class="row">
              <label class="search">${icon('search')}<input type="search" id="search" aria-label="搜索主题" placeholder="搜索名称、作者或 ID"></label>
            </div>
            <div class="row" id="filters">
              <select id="category" aria-label="主题分类"><option value="">全部分类</option></select>
              <select id="tone" aria-label="筛选明暗"><option value="">全部明暗</option><option value="light">浅色</option><option value="dark">深色</option></select>
            </div>
            <div class="row between"><small id="count"></small>
              <button class="flat" id="openLocal">${icon('folder')}<span>主题目录</span></button>
            </div>
          </div>
          <div id="list" aria-label="主题列表"></div>
          <div class="hint"><span id="hintText"></span><button class="flat" id="quick"></button></div>
        </div>
        <div class="section" id="edit" hidden>
          <label class="control">主题名称<input id="name" type="text" maxlength="48" required></label>
          <div class="control">
            <div class="row between"><label for="area">编辑区域</label>
              <div class="row">
                <button id="undo" class="flat" title="撤销上次调整" aria-label="撤销">${icon('undo')}撤销</button>
                <button id="redo" class="flat" title="重做上次调整" aria-label="重做">${icon('redo')}重做</button>
              </div>
            </div>
            <select id="area"></select>
          </div>
          <div class="group">
            <div class="row between"><h3>区域配色</h3><button class="flat" id="resetArea">${icon('reset')}恢复此区域</button></div>
            ${['bg', 'fg', 'border'].map(field => `<div class="color" data-field="${field}">
              <label for="${field}"></label><input type="color" id="${field}">
              <input type="text" class="hex" maxlength="7" autocomplete="off" spellcheck="false">
              <button class="flat" data-reset="${field}">${icon('reset')}</button>
            </div>`).join('')}
            <small id="contrast"></small>
          </div>
          <div class="group">
            <div class="row between"><h3>背景图片</h3><button id="removeImage" class="flat danger" hidden>移除图片</button></div>
            <input type="file" id="imageInput" hidden accept="image/png,image/jpeg,image/webp,image/avif">
            <button id="imagePick">${icon('image')}选择本地图片</button>
            <div id="imageOptions" hidden>
              <div class="row"><label for="opacity">不透明度</label>
                <input id="opacity" style="flex:1" type="range" min="0" max="100"><output id="opacityValue" for="opacity"></output>
              </div>
              <div class="row">
                <select id="fit" aria-label="图片适配">${options(IMAGE_FITS)}</select>
                <select id="position" aria-label="图片位置">${options(POSITIONS)}</select>
              </div>
            </div>
            <small id="imageHelp">支持 PNG、JPG、WebP、AVIF，单张不超过 12 MB。仅在本机处理。</small>
          </div>
          <div class="row between"><button id="sync" class="flat">同步到三种模式</button><button id="resetAll" class="flat">恢复全部区域</button></div>
        </div>
        <div class="section" id="import" hidden>
          <h3>导入主题</h3>
          <div class="segments" id="sources">${segments({ github: 'GitHub', url: 'URL', local: '本地' }, 'source')}</div>
          <label class="control"><span id="sourceLabel"></span><input type="text" id="path" spellcheck="false"></label>
          <div class="row" id="pickers">
            <button id="folder">${icon('folder')}选择目录</button><button id="file">${icon('upload')}选择文件</button>
          </div>
          <button id="useLibrary" hidden>${icon('folder')}设为默认本地主题库</button>
          <small id="sourceHelp"></small>
          <button id="install" class="primary">导入主题</button>
          <div class="group">
            <small>主题样式可以加载外部资源，请只导入可信来源。导入后可在「已安装」中预览并应用。</small>
            <button id="openRoot" class="flat">${icon('folder')}打开主题目录</button><div id="location"></div>
          </div>
        </div>
      </div>
      <section id="preview" aria-label="主题预览">
        <div class="tools">
          <h3>实时预览</h3>
          <div class="row">
            <button id="compare" class="flat" aria-pressed="false" hidden>对照原样</button>
            <div class="segments">${segments(MODES, 'mode')}</div>
          </div>
        </div>
        <div class="stage">
          <iframe title="FlyMD 主题示例" sandbox="allow-same-origin"></iframe>
          <div id="loading" hidden>正在加载预览…</div>
        </div>
        <div id="info"></div>
      </section>
    </div>
    <footer>
      <div role="status" aria-live="polite" id="feedback"></div>
      <button id="stop" hidden>停止安装</button><div id="actions"></div>
    </footer>
  </section>
</div>`

/** 用浏览器把各层底色合成一个像素，保留半透明选区、引用块和 color-mix 的实际观感。 */
function sampleColors(doc, key) {
  const element = doc.querySelector('[data-area="' + key + '"]')
  const pixel = doc.getElementById('swatch').getContext('2d', { willReadFrequently: true })
  const paint = color => {
    pixel.fillStyle = color
    pixel.fillRect(0, 0, 1, 1)
  }
  const readHex = () => {
    const rgb = pixel.getImageData(0, 0, 1, 1).data.slice(0, 3)
    return '#' + Array.from(rgb, value => value.toString(16).padStart(2, '0')).join('')
  }
  const layers = []
  for (let node = element; node; node = node.parentElement) {
    layers.push(doc.defaultView.getComputedStyle(node).backgroundColor)
  }
  paint('#ffffff')
  layers.reverse().forEach(paint)
  const bg = readHex()
  const style = doc.defaultView.getComputedStyle(element)
  paint(style.color)
  const fg = readHex()
  paint(bg)
  if (key === 'gutter') paint(doc.defaultView.getComputedStyle(element.querySelector('.active')).color)
  else paint(AREAS[key].border === '光标' ? style.caretColor : style.borderLeftColor)
  return { bg, fg, border: readHex() }
}

function paletteOf(meta) {
  const fallback = ['#f8fafb', '#223b4a', '#168076', '#dae6eb']
  return fallback.map((color, i) => HEX.test(meta.palette?.[i]) ? meta.palette[i] : color)
}

function button(action, label, style = '', symbol = '') {
  return `<button data-action="${action}" class="${style}">${symbol ? icon(symbol) : ''}${label}</button>`
}

/** 同一时刻只有一个窗口；切页和关闭都必须保留未确认的草稿。 */
async function renderSettingsPanel(entry = 'installed') {
  if (closeSettings) return
  const context = CTX
  const host = document.createElement('div')
  host.id = 'flymd-theme-settings-overlay'
  const dark = document.body.classList.contains('dark-mode') ||
    (!document.body.classList.contains('light-mode') && window.matchMedia('(prefers-color-scheme: dark)').matches)
  host.toggleAttribute('data-dark', dark)
  const root = host.attachShadow({ mode: 'open' })
  root.innerHTML = PANEL_HTML
  const $ = selector => root.querySelector(selector)
  const all = selector => [...root.querySelectorAll(selector)]
  const frame = $('iframe')
  const previousFocus = document.activeElement
  const shortcuts = new AbortController()
  let idx = {}
  const localColors = new Map()
  let page = 'installed'
  let source = 'github'
  let mode = 'read'
  let area = 'read'
  let current = null
  let draft = null
  let dirty = false
  const past = []
  const future = []
  let lastAdjustment = ''
  let adjustedAt = 0
  let busy = false
  let sequence = 0
  let library = null
  let libraryDir = ''
  let doc
  const libraryRepo = parseGithubInput(LIBRARY_REPO)
  const recentPacks = new Set()
  let savedLibraryDir = ''

  closeSettings = () => {
    sequence++
    shortcuts.abort()
    batchProgress = null
    host.remove()
    closeSettings = null
    previousFocus?.focus({ preventScroll: true })
  }
  const frameReady = new Promise(resolve => frame.addEventListener('load', resolve, { once: true }))
  frame.srcdoc = PREVIEW_HTML
  $('#loading').hidden = false
  document.body.appendChild(host)

  function feedback(message = '', error = false) {
    $('#feedback').textContent = message
    $('#feedback').classList.toggle('warn', error)
  }

  async function run(operation) {
    if (busy) return
    busy = true
    // 桌面端文件和存储操作会跨进程，避免控件显示可点击但点击被忽略。
    for (const button of all('header button')) button.disabled = true
    $('.layout').inert = true
    $('#actions').inert = true
    let stopped = false
    batchProgress = (index, total, name) => {
      if (stopped) return false
      $('#stop').hidden = false
      feedback('正在安装 ' + index + ' / ' + total + ' · ' + name)
      return true
    }
    $('#stop').onclick = () => {
      stopped = true
      $('#stop').disabled = true
      feedback('当前主题处理完成后停止，保留已安装的主题。')
    }
    try {
      await operation()
    } catch (error) {
      console.warn('[主题管理器] 操作未完成', error)
      feedback(error.message || String(error), true)
    } finally {
      busy = false
      for (const button of all('header button')) button.disabled = false
      $('.layout').inert = false
      $('#actions').inert = false
      $('#stop').hidden = true
      $('#stop').disabled = false
      if (host.isConnected) batchProgress = null
      if (host.isConnected && !root.activeElement) $('.dialog').focus({ preventScroll: true })
    }
  }

  async function discardChanges() {
    if (!dirty) return true
    return context.ui.confirm('还有未保存的修改，确定放弃吗？')
  }

  async function requestClose() {
    if (!busy && await discardChanges() && host.isConnected) closeSettings()
  }

  function paintInfo(sample) {
    const name = draft ? $('#name').value.trim() || '未命名主题' : current?.name || DEFAULT_LABEL
    const meta = current?.meta || {}
    const description = draft ? '基于 ' + draft.baseName + ' · 点击预览中的位置即可编辑对应区域' :
      [meta.category, meta.description || (current?.id ? current.id : '沿用 FlyMD 的外观和排版偏好'),
        meta.version && 'v' + meta.version, meta.author].filter(Boolean).join(' · ')
    const colors = draft ? Object.values(sample || sampleColors(doc, area)).slice(0, AREAS[area].border ? 3 : 2) : paletteOf(meta)
    $('#info').innerHTML = `<div class="row between"><h3 class="ellipsis">${escHtml(name)}</h3>
      <div class="chips">${colors.map(color => `<i style="background:${color}" title="${color}"></i>`).join('')}</div></div>
      <div class="summary">${escHtml(description)}</div>`
  }

  function showActions() {
    let html = ''
    if (page === 'custom') {
      html = button('cancel', '取消', 'flat')
      if (draft?.id) html += button('copy', '另存并应用')
      html += button('save', '保存并应用', 'primary', 'check')
    } else if (page === 'library' && current?.pack) {
      html = button('custom', '基于此主题定制', '', 'edit') +
        button('install', idx[current.meta.id || current.id] ? '重新安装' : '安装主题', 'primary', 'add')
    } else if (page === 'installed' && current) {
      if (current.id) html += button('open', '目录', 'flat', 'folder') + button('delete', '删除', 'flat danger', 'trash')
      if (!current.failed) {
        if (current.id && context.saveFileWithDialog) html += button('export', '导出', 'flat', 'upload')
        html += button('custom', current.custom ? '编辑主题' : '自定义', '', 'edit')
        if (current.id !== cachedCurrentId) html += button('apply', '应用主题', 'primary', 'check')
        else html += '<button class="primary" disabled>' + icon('check') + '正在使用</button>'
      }
    }
    $('#actions').innerHTML = html
  }

  /** 分类来自清单，不认识的新分类也可以直接显示。老主题保持可用。 */
  function fillCategories(records) {
    const counts = new Map()
    for (const meta of Object.values(records)) {
      const name = String(meta.category || '其他')
      counts.set(name, (counts.get(name) || 0) + 1)
    }
    const select = $('#category')
    const previous = select.value
    select.replaceChildren(new Option('全部分类', ''))
    for (const [name, count] of counts) select.add(new Option(name + ' · ' + count, name))
    if (counts.has(previous)) select.value = previous
    select.hidden = !counts.size || (counts.size === 1 && counts.has('其他'))
  }

  /** 筛选后只保留匹配的预览，避免当前卡片和将要安装的主题不同。 */
  function filterList() {
    renderList()
    if (page === 'library' && !library) return
    const list = $('#list')
    const first = list.querySelector('[data-id]')
    list.scrollTop = 0
    if (!first) {
      sequence++
      current = null
      $('#info').replaceChildren()
      $('#actions').replaceChildren()
      $('#loading').textContent = '暂无符合条件的主题'
      $('#loading').hidden = false
      feedback()
    } else if (!list.querySelector('[aria-pressed=true]')) {
      void selectTheme(first.dataset.id || null)
    }
  }


  function renderList() {
    const online = page === 'library'
    const records = online ? library || {} : { '': { name: DEFAULT_LABEL, description: '跟随应用设置' }, ...idx }
    const query = $('#search').value.trim().toLowerCase()
    const category = $('#category').value
    const tone = $('#tone').value
    const matched = Object.entries(records).filter(([id, item]) => {
      const section = item.category || (id ? '其他' : '默认')
      if (category && section !== category) return false
      if (tone) {
        const bg = item.palette?.[0]
        if (!bg || !HEX.test(bg)) return false
        const isDark = contrast(bg, '#ffffff') > contrast(bg, '#000000')
        if ((tone === 'dark') !== isDark) return false
      }
      return [id, item.name, item.author, item.description, section].join(' ').toLowerCase().includes(query)
    })
    const filtered = query || tone || category
    $('#count').textContent = (online ? (libraryDir ? '本地主题库' : '在线主题库') : '已安装') + ' · ' +
      (filtered ? matched.length + ' 项匹配' : Object.keys(online ? records : idx).length + ' 个主题')
    $('#openLocal span').textContent = online ? (libraryDir ? '在线主题库' : '本地主题库') : '主题目录'
    $('#hintText').textContent = online ? (libraryDir ? basename(libraryDir) : LIBRARY_REPO) : '想试试其他配色？'
    $('#quick').textContent = online ? (library ? (filtered ? '安装筛选结果' : '全部安装') : '重试') : '浏览主题库'
    $('#quick').disabled = !!(online && library && !matched.length)
    const list = $('#list')
    const restoreFocus = list.contains(root.activeElement)
    list.innerHTML = matched.map(([id, meta]) => {
      const [bg, fg, accent] = paletteOf(meta)
      const checked = online ? !!idx[meta.id || id] : (id || null) === cachedCurrentId
      const detail = [meta.author, meta.version && 'v' + meta.version].filter(Boolean).join(' · ')
      const caption = checked ? (online ? '已安装' : '正在使用') : meta.description || detail || id
      const series = meta.category && !category ? `<span class="series">${escHtml(meta.category)} · </span>` : ''
      return `<button class="item" data-id="${escHtml(id)}" aria-pressed="${!!current && current.id === (id || null)}">
        <span class="sample" style="background:${bg};color:${fg};--swatch:${accent}">Aa</span>
        <span style="min-width:0"><strong>${escHtml(meta.name || id)}</strong><small class="caption">${series}${escHtml(caption)}</small></span>
        ${checked ? icon('check') : ''}</button>`
    }).join('')
    if (restoreFocus) list.querySelector('[aria-pressed=true]')?.focus({ preventScroll: true })
    if (!matched.length) {
      const message = filtered ? '没有匹配的主题，试试其他关键词。' : '点击「本地主题库」可浏览下载好的主题目录。'
      list.innerHTML = '<div class="empty">' + message + '</div>'
    }
  }

  function switchMode(next) {
    mode = next
    showMode(doc, mode)
    for (const el of all('[data-mode]')) el.setAttribute('aria-pressed', String(el.dataset.mode === mode))
  }

  function setBase(css) {
    doc.getElementById('base').textContent = displayCss(css)
    doc.getElementById('images').textContent = ''
    doc.getElementById('changes').textContent = ''
    doc.querySelector('article').parentElement.scrollTop = 0
  }

  /** 在当前主题库中复用预览和安装的下载，失败后允许再次点选重试。本地文件每次重新读取。 */
  async function readLibraryPack(id) {
    const meta = library[id]
    if (meta.file) return readLocalPack(meta.file)
    if (!meta.download) meta.download = downloadGithubTheme(libraryRepo, ['main'], id)
    const pending = meta.download
    try {
      const pack = await pending
      if (!pack) throw new Error('未找到该主题，请刷新后重试')
      // 图集内联后有数 MB，连续翻看整库只保留最近四份，防止窗口内存随主题数量增长。
      recentPacks.delete(meta)
      recentPacks.add(meta)
      if (recentPacks.size > 4) {
        const oldest = recentPacks.values().next().value
        recentPacks.delete(oldest)
        delete oldest.download
      }
      return pack
    } catch (error) {
      if (pending === meta.download) delete meta.download
      throw error
    }
  }


  /** 选中只改变小窗，慢速返回的网络请求不能覆盖后来选中的主题。 */
  async function selectTheme(id) {
    const ticket = ++sequence
    const online = page === 'library'
    const meta = online ? library[id] : idx[id] || {}
    current = { id, name: meta.name || id || DEFAULT_LABEL, meta }
    feedback()
    $('#actions').replaceChildren()
    $('#loading').hidden = false
    $('#loading').textContent = '正在加载预览…'
    for (const el of all('[data-id]')) el.setAttribute('aria-pressed', String((el.dataset.id || null) === id))
    try {
      let css = ''
      if (online) {
        const pack = await readLibraryPack(id)
        css = pack.sourceDir ? await inlineCssAssets(pack.rawCss, pack.sourceDir) : pack.rawCss
        if (ticket !== sequence) return
        const { name, author, version, description } = pack.manifest || parseCssMeta(css)
        const category = pack.manifest?.category || meta.category
        Object.assign(meta, { id: pack.manifest?.id || id, name, author, version, description, category, palette: themePalette(css) })
        current.name = meta.name || id
        current.pack = pack
      } else if (id) {
        css = await readThemeCss(id)
      }
      if (ticket !== sequence) return
      current.css = css
      current.custom = parseCustomCss(css)
      if (id && !meta.palette) meta.palette = themePalette(css)
      setBase(css)
      $('#loading').hidden = true
      feedback(online ? '预览不会安装主题。' : '仅在小窗预览，应用后才会改变编辑器。')
    } catch (error) {
      if (ticket !== sequence) return
      current.failed = true
      setBase('')
      $('#loading').textContent = '无法预览，重新选择可重试'
      feedback(error.message, true)
    }
    renderList()
    paintInfo()
    showActions()
  }

  /** 本地主题库和在线仓库均按需读取；离线使用不依赖网络。 */
  async function browseLibrary(dir = '') {
    const ticket = ++sequence
    current = null
    library = null
    recentPacks.clear()
    libraryDir = dir
    fillCategories({})
    $('#actions').replaceChildren()
    $('#info').replaceChildren()
    $('#loading').hidden = false
    $('#loading').textContent = '正在载入主题库…'
    feedback('正在读取主题目录…')
    renderList()
    try {
      const entries = {}
      if (dir) {
        const catalog = joinPath(dir, 'catalog.json')
        if (await pathExists(catalog)) {
          try {
            const data = readCatalog(await readText(catalog))
            for (const [id, item] of Object.entries(data)) entries[id] = { ...item, file: joinPath(dir, id, 'theme.json') }
          } catch (error) {
            console.warn('[主题管理器] 本地索引读取失败，改为扫描目录', error)
          }
        }
        const folders = Object.keys(entries).length ? [] : await listDirEntries(dir) || []
        for (const entry of folders) {
          if (ticket !== sequence) return
          const id = entry.name || entry
          if (!validId(id) || id.startsWith('.') || entry.isSymlink) continue
          const file = joinPath(dir, id, 'theme.json')
          if (!(await pathExists(file))) continue
          try {
            const pack = await readLocalPack(file)
            entries[id] = { ...pack.manifest, file, palette: themePalette(pack.rawCss) }
          } catch (error) {
            console.warn('[主题管理器] 本地主题预览不可用', id, error)
          }
        }
        if (!Object.keys(entries).length) throw new Error('请选择含多个主题包的根目录，例如 flymd-theme-list')
      } else {
        try {
          const text = await fetchText(rawUrl(libraryRepo, 'catalog.json', 'main'))
          Object.assign(entries, readCatalog(text))
        } catch (error) {
          if (ticket !== sequence) return
          console.warn('[主题管理器] 索引不可用，改为读取 GitHub 文件树', error)
          const { paths } = await discoverGithubThemes(libraryRepo, ['main'])
          for (const id of paths) entries[id] = { name: id.replace(/(^|-)(\w)/g, (_, sep, c) => (sep ? ' ' : '') + c.toUpperCase()) }
        }
      }
      if (ticket !== sequence) return
      library = entries
      fillCategories(entries)
      renderList()
      const first = $('#list [data-id]')
      if (first) await selectTheme(first.dataset.id)
      else filterList()
    } catch (error) {
      if (ticket !== sequence) return
      $('#loading').textContent = '暂时无法打开主题库'
      feedback(error.message + '。可切换来源或重试。', true)
    }
  }

  /** 区域值每次都整体替换，历史只需浅拷贝。合并连续调色与拖动，避免每一帧都占一次撤销。 */
  function remember(field = '') {
    const key = area + ':' + field
    const time = Date.now()
    if (!field || lastAdjustment !== key || time - adjustedAt > 700) {
      past.push({ areas: { ...draft.areas }, area })
      if (past.length > 30) past.shift()
    }
    lastAdjustment = field ? key : ''
    adjustedAt = time
    future.length = 0
    dirty = true
  }

  function travel(from, to) {
    if (!from.length) return
    const state = from.pop()
    to.push({ areas: draft.areas, area })
    draft.areas = state.areas
    lastAdjustment = ''
    dirty = true
    doc.getElementById('images').textContent = imageRules(draft.areas)
    selectArea(state.area)
  }

  function compare(original) {
    doc.getElementById('changes').sheet.disabled = original
    doc.getElementById('images').sheet.disabled = original
    $('#compare').setAttribute('aria-pressed', String(original))
    $('#compare').textContent = original ? '返回草稿' : '对照原样'
  }

  function updateDraft(imagesChanged = false) {
    compare(false)
    $('#undo').disabled = !past.length
    $('#redo').disabled = !future.length
    if (imagesChanged) doc.getElementById('images').textContent = imageRules(draft.areas)
    doc.getElementById('changes').textContent = customRules(draft.areas)
    const colors = sampleColors(doc, area)
    const ratio = contrast(colors.bg, colors.fg)
    $('#contrast').classList.toggle('warn', ratio < 4.5)
    $('#contrast').textContent = '底色对比度 ' + ratio.toFixed(1) + ' ∶ 1' + (ratio < 4.5 ? ' · 文字可能不易辨认' : '')
    const count = Object.keys(draft.areas).length
    feedback('已定制 ' + count + ' 个区域' + (dirty ? ' · 有未保存的修改' : ''))
    $('#sync').hidden = !Object.hasOwn(MODES, area)
    $('#sync').disabled = !draft.areas[area]
    $('#resetArea').disabled = !draft.areas[area]
    $('#resetAll').disabled = !count
    for (const el of all('[data-reset]')) el.disabled = !draft.areas[area]?.[el.dataset.reset]
    for (const el of all('#area option')) {
      el.textContent = AREAS[el.value].label + (draft.areas[el.value] ? ' · 已定制' : '')
    }
    paintInfo(colors)
    return colors
  }

  function fillArea(imagesChanged = false) {
    const colors = updateDraft(imagesChanged)
    const values = draft.areas[area] || {}
    const labels = { bg: '背景色', fg: '文字色', border: AREAS[area].border }
    $('#area').value = area
    for (const row of all('[data-field]')) {
      const field = row.dataset.field
      const label = labels[field]
      row.hidden = !label
      row.querySelector('label').textContent = label || ''
      const hex = row.querySelector('.hex')
      hex.value = (values[field] || colors[field]).toUpperCase()
      hex.setAttribute('aria-label', label + '十六进制色值')
      hex.removeAttribute('aria-invalid')
      row.querySelector('input[type=color]').value = hex.value
      row.querySelector('button').title = '恢复' + label
      row.querySelector('button').setAttribute('aria-label', '恢复' + label)
    }
    $('#imageOptions').hidden = $('#removeImage').hidden = !values.image
    $('#imageHelp').hidden = !!values.image
    $('#imagePick').innerHTML = values.image ? '<img id="thumbnail" alt="">更换图片' : icon('image') + '选择本地图片'
    if (values.image) {
      $('#thumbnail').src = values.image
      $('#opacity').value = String(values.opacity)
      $('#opacityValue').textContent = values.opacity + '%'
      $('#fit').value = values.fit
      $('#position').value = values.position
    }
  }

  function selectArea(key, scroll = true) {
    area = key
    if (Object.hasOwn(MODES, key)) switchMode(key)
    else if (key === 'status' || key === 'gutter') switchMode('edit')
    else if (mode === 'edit' && AREAS[key].target.startsWith(CONTENT)) switchMode('read')
    fillArea()
    if (scroll) doc.querySelector('[data-area="' + key + '"]')?.scrollIntoView({ block: 'nearest' })
  }

  function editCurrent() {
    if (current.failed) throw new Error('请先选择一个可预览的主题')
    draft = current.custom ? structuredClone(current.custom) : { baseName: current.name, baseCss: current.css, areas: {} }
    draft.id = current.custom && !current.pack ? current.id : null
    $('#name').value = (draft.id ? current.name : (current.id ? current.name + ' · 自定义' : '我的主题')).slice(0, 48)
    dirty = false
    past.length = 0
    future.length = 0
    lastAdjustment = ''
    setBase(draft.baseCss)
    doc.body.setAttribute('data-pick', '')
    doc.getElementById('images').textContent = imageRules(draft.areas)
    const key = Object.keys(draft.areas)[0] || mode
    selectArea(key)
    showActions()
  }

  function changeArea(patch, imagesChanged = false) {
    remember(imagesChanged ? '' : Object.keys(patch)[0])
    const values = { ...draft.areas[area], ...patch }
    for (const key of Object.keys(values)) {
      if (values[key] === undefined) delete values[key]
    }
    if (Object.keys(values).length) draft.areas[area] = values
    else delete draft.areas[area]
    if (imagesChanged) fillArea(true)
    else updateDraft()
  }

  function setSource(value) {
    source = value
    const [label, placeholder, help] = {
      github: ['仓库或目录链接', LIBRARY_REPO + '/nord', '支持 owner/repo、owner/repo/子目录@分支、GitHub 目录链接和单文件链接。'],
      url: ['主题链接', 'https://example.com/theme.json', '粘贴 theme.json 或 CSS 文件的完整地址。'],
      local: ['文件或目录路径', '选择或粘贴本地绝对路径', '选择 CSS 或主题目录可直接导入。选择完整主题库目录后，可将它设为默认，按需浏览和安装。'],
    }[source]
    for (const el of all('[data-source]')) el.setAttribute('aria-pressed', String(el.dataset.source === source))
    $('#sourceLabel').textContent = label
    $('#sourceHelp').textContent = help
    $('#pickers').hidden = $('#useLibrary').hidden = source !== 'local'
    $('#path').placeholder = placeholder
    $('#path').value = ''
    $('#location').textContent = '主题目录：' + THEMES_ROOT + (savedLibraryDir ? '　默认主题库：' + savedLibraryDir : '')
    feedback()
  }

  async function switchPage(next, id = cachedCurrentId) {
    if (page === 'custom' && next !== 'custom' && !(await discardChanges())) return
    if (next === 'custom' && draft) return
    if (next === 'custom' && (!$('#loading').hidden || !current || current.failed)) {
      // 网络不可用或预览失败时仍能从 FlyMD 默认外观开始编辑。
      current = { id: null, name: DEFAULT_LABEL, css: '', meta: {} }
      $('#loading').hidden = true
    }
    const backToLibrary = next === 'library' && page === 'custom' && current?.pack && library
    sequence++
    page = next
    if (next !== 'custom' && !backToLibrary) {
      $('#category').value = ''
      $('#search').value = ''
      $('#tone').value = ''
    }
    $('#browse').hidden = page !== 'installed' && page !== 'library'
    $('#edit').hidden = page !== 'custom'
    $('#import').hidden = page !== 'import'
    $('#compare').hidden = page !== 'custom'
    compare(false)
    $('.pane').scrollTop = 0
    $('#list').scrollTop = 0
    for (const el of all('[data-page]')) el.setAttribute('aria-pressed', String(el.dataset.page === page))
    if (page === 'custom') {
      editCurrent()
      return
    }
    draft = null
    dirty = false
    doc.body.removeAttribute('data-pick')
    $('#actions').replaceChildren()
    if (page === 'library') {
      if (!backToLibrary) return browseLibrary(libraryDir)
      renderList()
      await selectTheme(current.id)
      $('#list [aria-pressed=true]')?.scrollIntoView({ block: 'nearest' })
      return
    }
    if (page === 'import') {
      setSource(source)
      current = { id: null, name: DEFAULT_LABEL, css: '', meta: {} }
      setBase('')
      $('#loading').hidden = true
      paintInfo()
      return
    }
    idx = await loadIndex()
    if (!host.isConnected || page !== 'installed') return
    // 旧索引没有色样。只在本窗口按需读取一次，不向旧索引写入数据。
    for (const [key, item] of Object.entries(idx)) {
      if (!item.category && item.source === 'custom') item.category = '自定义'
      if (item.palette) continue
      if (!localColors.has(key)) {
        try {
          const file = buildThemeCssPath(key)
          if (await pathExists(file)) localColors.set(key, themePalette(await readText(file)))
        } catch (error) {
          console.warn('[主题管理器] 无法读取主题色样', key, error)
        }
      }
      if (!host.isConnected || page !== 'installed') return
      item.palette = localColors.get(key)
    }
    fillCategories(idx)
    renderList()
    await selectTheme(id && idx[id] ? id : null)
    $('#list [aria-pressed=true]')?.scrollIntoView({ block: 'nearest' })
  }

  async function saveDraft(copy) {
    const name = $('#name').value.trim()
    if (!name) throw new Error('请输入主题名称')
    if ($('.hex[aria-invalid=true]')) throw new Error('请修正无效的颜色值')
    const updating = !copy && !!draft.id
    const id = updating ? draft.id : 'custom-' + Date.now().toString(36)
    const savedName = copy && current.name === name ? name + ' · 副本' : name
    const manifest = { id, name: savedName, author: '我', version: '1.0.0', description: '基于 ' + draft.baseName + ' 自定义' }
    const rawCss = makeCustomCss(draft.baseCss, draft.baseName, draft.areas)
    const result = await installTheme({ rawCss, manifest, sourceLabel: 'custom', overwrite: updating })
    if (!result) return
    await applyThemeById(id)
    dirty = false
    await switchPage('installed', id)
    feedback('已保存并应用「' + savedName + '」')
  }

  async function finishInstall(result) {
    if (!result) {
      feedback('已取消安装')
      return
    }
    if (cachedCurrentId && (result.batch || result.id === cachedCurrentId)) await applyThemeById(cachedCurrentId)
    await switchPage('installed', result.id || cachedCurrentId)
    feedback(result.batch ? result.message : '已安装「' + result.name + '」')
  }

  async function doAction(action) {
    if (action === 'custom') return switchPage('custom')
    if (action === 'cancel') return switchPage(current.pack ? 'library' : 'installed', current.id)
    if (action === 'copy' || action === 'save') return saveDraft(action === 'copy')
    if (action === 'open') return openFolder(buildThemeDir(current.id))
    if (action === 'install') return finishInstall(await installTheme(current.pack))
    if (action === 'export') {
      const path = await context.saveFileWithDialog({
        filters: [{ name: 'CSS 主题', extensions: ['css'] }],
        defaultName: current.id + '.css', data: new TextEncoder().encode(current.css),
      })
      if (path) {
        console.info('[主题管理器] 已导出主题', current.id)
        feedback('已导出「' + current.name + '」，可通过本地文件导入')
      }
      return
    }
    if (action === 'apply') {
      await applyThemeById(current.id)
      renderList()
      showActions()
      feedback('已应用「' + current.name + '」')
    } else if (action === 'delete' && await context.ui.confirm('确定删除主题「' + current.name + '」及其主题文件吗？')) {
      await uninstallTheme(current.id)
      await switchPage('installed')
      feedback('已删除主题')
    }
  }

  try {
    await frameReady
    if (!host.isConnected) return
    doc = frame.contentDocument
    const localRoot = await context.storage.get(STORAGE_KEY_LIBRARY)
    if (!host.isConnected) return
    if (typeof localRoot === 'string' && localRoot.trim()) {
      savedLibraryDir = localRoot.trim()
      libraryDir = savedLibraryDir
    }
    doc.body.classList.toggle('dark-mode', dark)
    doc.body.classList.toggle('light-mode', !dark)
    const hostContainer = document.querySelector('#app .container')
    for (const key of ['--bg', '--preview-bg', '--wysiwyg-bg', '--font-body', '--font-mono']) {
      const value = hostContainer?.style.getPropertyValue(key)
      if (value) doc.documentElement.style.setProperty(key, value)
    }
    for (const key of ['--chrome-bg', '--chrome-panel-bg']) {
      const value = document.body.style.getPropertyValue(key)
      if (value) doc.documentElement.style.setProperty(key, value)
    }
    // 行号数量跟随固定的示例文本，不访问宿主中的笔记。
    const lines = doc.querySelector('.editor').textContent.split('\n')
    doc.querySelector('.editor-gutter').innerHTML = lines.map((_, index) =>
      `<div class="editor-line-number${index === 0 ? ' active' : ''}">${index + 1}</div>`).join('')
    switchMode('read')
    $('#area').innerHTML = options(Object.fromEntries(Object.entries(AREAS).map(([key, item]) => [key, item.label])))
    $('#close').onclick = requestClose
    $('.mask').onclick = event => { if (event.target === $('.mask')) void requestClose() }
    const onKey = event => {
      event.stopPropagation()
      if (event.isComposing) return
      if (event.key === 'Escape') {
        event.preventDefault()
        void requestClose()
      } else if (event.key === 'Tab') {
        const controls = all('button:not(:disabled), input, select').filter(el => el.getClientRects().length && !el.closest('[inert]'))
        const step = event.shiftKey ? -1 : 1
        const i = controls.indexOf(root.activeElement)
        event.preventDefault()
        controls[(i + step + controls.length) % controls.length]?.focus()
      } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
        event.preventDefault()
        if (draft) void run(() => saveDraft(false))
      }
    }
    // 按钮重绘或设为 inert 时焦点会短暂回到宿主，在窗口范围内仍需响应关闭、保存和制表键。
    window.addEventListener('keydown', event => {
      const save = (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's'
      if (event.key === 'Escape' || event.key === 'Tab' || save) onKey(event)
    }, { capture: true, signal: shortcuts.signal })
    root.addEventListener('keydown', event => event.stopPropagation())
    doc.addEventListener('keydown', onKey)
    doc.addEventListener('click', event => {
      event.preventDefault()
      const key = event.target.closest('[data-area]')?.dataset.area
      if (draft && key && !busy) selectArea(key, false)
    })
    $('nav').onclick = event => {
      const next = event.target.closest('[data-page]')?.dataset.page
      if (next && next !== page && !busy) void switchPage(next).catch(error => feedback(error.message, true))
    }
    for (const el of all('[data-mode]')) el.onclick = () => {
      switchMode(el.dataset.mode)
      if (draft) selectArea(mode)
    }
    $('#search').oninput = filterList
    $('#tone').onchange = filterList
    $('#category').onchange = filterList
    $('#list').onclick = event => {
      const item = event.target.closest('[data-id]')
      if (item) void selectTheme(item.dataset.id || null)
    }
    $('#actions').onclick = event => {
      const action = event.target.closest('[data-action]')?.dataset.action
      if (action) void run(() => doAction(action))
    }
    $('#openLocal').onclick = async () => {
      if (page === 'installed') return run(() => openFolder(THEMES_ROOT))
      try {
        const dir = libraryDir ? '' : savedLibraryDir || await pickThemePath(true)
        if (dir != null && page === 'library') {
          $('#search').value = ''
          $('#tone').value = ''
          await browseLibrary(dir)
        }
      } catch (error) {
        feedback(error.message, true)
      }
    }
    $('#quick').onclick = () => {
      if (page === 'installed') return switchPage('library')
      if (!library) return browseLibrary(libraryDir)
      void run(async () => {
        const install = async id => installTheme(await readLibraryPack(id))
        feedback('正在安装主题库…')
        const ids = all('#list [data-id]').map(item => item.dataset.id)
        const result = await installBatch(ids, install, id => library[id].name)
        await finishInstall(result)
      })
    }

    $('#name').oninput = () => { dirty = true; updateDraft() }
    $('#undo').onclick = () => travel(past, future)
    $('#redo').onclick = () => travel(future, past)
    $('#compare').onclick = () => compare($('#compare').getAttribute('aria-pressed') !== 'true')
    $('#area').onchange = event => selectArea(event.target.value)
    for (const row of all('[data-field]')) {
      const field = row.dataset.field
      const color = row.querySelector('input[type=color]')
      const hex = row.querySelector('.hex')
      color.oninput = () => {
        hex.value = color.value.toUpperCase()
        hex.removeAttribute('aria-invalid')
        changeArea({ [field]: color.value })
      }
      hex.oninput = () => {
        const value = '#' + hex.value.trim().replace(/^#/, '')
        if (!HEX.test(value)) {
          hex.setAttribute('aria-invalid', 'true')
          feedback('请输入 6 位十六进制色值，例如 #198276', true)
          return
        }
        hex.removeAttribute('aria-invalid')
        color.value = value
        changeArea({ [field]: value })
      }
      row.querySelector('[data-reset]').onclick = () => changeArea({ [field]: undefined }, true)
    }
    $('#resetArea').onclick = () => {
      remember()
      delete draft.areas[area]
      fillArea(true)
    }
    $('#resetAll').onclick = () => run(async () => {
      if (await context.ui.confirm('恢复所有区域到基础主题？保存前仍可取消本次编辑。')) {
        remember()
        draft.areas = {}
        fillArea(true)
      }
    })
    $('#sync').onclick = () => run(async () => {
      const others = Object.keys(MODES).filter(key => key !== area)
      if (others.some(key => draft.areas[key]) && !(await context.ui.confirm('用当前背景和配色覆盖另两种模式的设置吗？'))) return
      remember()
      for (const key of others) draft.areas[key] = { ...draft.areas[area] }
      fillArea(true)
    })
    $('#imagePick').onclick = () => $('#imageInput').click()
    $('#imageInput').onchange = event => {
      const file = event.target.files[0]
      event.target.value = ''
      if (!file) return
      void run(async () => {
        const image = await readBackground(file)
        if (!host.isConnected) return
        const values = draft.areas[area]
        changeArea({
          image, bg: values?.bg || sampleColors(doc, area).bg, opacity: values?.opacity ?? 40,
          fit: values?.fit || 'cover', position: values?.position || 'center',
        }, true)
      })
    }
    $('#removeImage').onclick = () => changeArea({ image: undefined, fit: undefined, position: undefined, opacity: undefined }, true)
    $('#opacity').oninput = event => {
      $('#opacityValue').textContent = event.target.value + '%'
      changeArea({ opacity: Number(event.target.value) })
    }
    for (const id of ['fit', 'position']) $('#' + id).onchange = event => changeArea({ [id]: event.target.value })

    for (const el of all('[data-source]')) el.onclick = () => setSource(el.dataset.source)
    for (const id of ['file', 'folder']) $('#' + id).onclick = () => run(async () => {
      const path = await pickThemePath(id === 'folder')
      if (path) $('#path').value = path
    })
    $('#openRoot').onclick = () => run(() => openFolder(THEMES_ROOT))
    $('#useLibrary').onclick = () => run(async () => {
      const dir = $('#path').value.trim()
      if (!dir) throw new Error('请选择主题库的根目录')
      const file = joinPath(dir, 'catalog.json')
      if (!(await pathExists(file))) throw new Error('请选择含 catalog.json 的主题库目录。单个主题请使用导入。')
      readCatalog(await readText(file))
      await context.storage.set(STORAGE_KEY_LIBRARY, dir)
      if (await context.storage.get(STORAGE_KEY_LIBRARY) !== dir) throw new Error('未能保存本地主题库路径')
      savedLibraryDir = dir
      libraryDir = dir
      console.info('[主题管理器] 已选择默认本地主题库', basename(dir))
      await switchPage('library')
    })
    $('#install').onclick = () => run(async () => {
      const value = $('#path').value.trim()
      if (!value) throw new Error('请填写' + $('#sourceLabel').textContent)
      feedback('正在导入…')
      const install = { url: installFromUrl, github: installFromGithub, local: installFromLocal }[source]
      await finishInstall(await install(value))
    })
    $('#path').onkeydown = event => { if (event.key === 'Enter' && !event.isComposing) $('#install').click() }

    if (entry !== 'installed' && entry !== 'custom') idx = await loadIndex()
    if (['url', 'github', 'local'].includes(entry)) {
      source = entry
      await switchPage('import')
    } else if (entry === 'library') {
      await switchPage('library')
    } else {
      await switchPage('installed')
      if (entry === 'custom' && host.isConnected) await switchPage('custom')
    }
    $('.dialog').tabIndex = -1
    $('.dialog').focus({ preventScroll: true })
  } catch (error) {
    console.error('[主题管理器] 打开设置失败', error)
    if (host.isConnected) closeSettings()
    context.ui.notice('打开设置失败：' + error.message, 'err')
  }
}

/** 注册一次菜单并恢复上次选择，不重新写入用户偏好。 */
export async function activate(context) {
  if (CTX) deactivate()
  CTX = context
  THEMES_ROOT = await resolveThemesRoot()
  updateMenu(await loadIndex())
  removeMenuItem = context.addMenuItem({ label: '主题', title: '主题管理器', children: menuChildren })
  startMenuObserver()
  const id = await loadCurrentId()
  if (id) {
    try {
      await applyThemeById(id, true)
    } catch (error) {
      context.ui.notice('恢复主题失败：' + error.message, 'err')
    }
  }
}

/** 清理窗口、菜单监听和注入样式，保留磁盘主题及上次选择。 */
export function deactivate() {
  closeSettings?.()
  menuObserver?.disconnect()
  menuObserver = null
  if (typeof removeMenuItem === 'function') removeMenuItem()
  removeMenuItem = null
  document.getElementById(STYLE_TAG_ID)?.remove()
  cachedCurrentId = null
  menuChildren.length = 0
  themeItems = []
  legacyIds.clear()
  THEMES_ROOT = ''
  CTX = null
}

/** 宿主打开设置时传入精简上下文，继续使用激活阶段提供的文件 API。 */
export async function openSettings(context) {
  if (!CTX) CTX = context
  if (!THEMES_ROOT) THEMES_ROOT = await resolveThemesRoot()
  await renderSettingsPanel()
}
