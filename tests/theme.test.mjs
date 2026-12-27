import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

// FlyMD 通过 data URL 载入单文件插件。私有方法只在测试模块内导出，安装包不需要测试依赖。
const source = await readFile(new URL('../main.js', import.meta.url), 'utf8')
const testExports = `
export { AREAS, parseGithubInput, parseCssMeta, makeCustomCss, parseCustomCss, themePalette, readCatalog,
  applyThemeById, installTheme, installFromLocal, uninstallTheme, downloadGithubTheme, resolveThemesRoot }
`
const plugin = await import('data:text/javascript;charset=utf-8,' + encodeURIComponent(source + testExports))
const root = '/app/flymd/themes'
const theme = { rawCss: '.container { --bg: #fafafa; }', manifest: { id: 'paper', name: '纸张' } }

/** 模拟宿主公开的存储与文件 API，所有读写均在内存中进行。 */
async function setup(t) {
  const db = {}
  const files = new Map()
  const nodes = new Map()
  const dirs = new Set()
  let menu
  globalThis.document = {
    getElementById: id => nodes.get(id),
    querySelectorAll: () => [],
    createElement: () => ({ dataset: {}, remove() { nodes.delete(this.id) } }),
    head: { appendChild(el) { nodes.set(el.id, el) } },
  }
  const ctx = {
    getPluginDataDir: async () => '/app/flymd/plugin-data/theme-manager/a',
    invoke: async () => { throw new Error('没有原生命令') },
    ui: { confirm: async () => true, notice: () => {} },
    addMenuItem: options => { menu = options; return () => { menu = null } },
    storage: { get: async key => structuredClone(db[key]), set: async (key, val) => { db[key] = structuredClone(val) } },
    exists: async path => files.has(path) || dirs.has(path),
    ensureDir: async path => { dirs.add(path); return true },
    removePath: async path => {
      for (const name of files.keys()) if (name.startsWith(path + '/')) files.delete(name)
      return dirs.delete(path)
    },
    readTextFile: async path => files.get(path),
    readFileBinary: async path => files.get(path),
    writeTextFile: async (path, text) => files.set(path, text),
    writeFileBinary: async (path, data) => files.set(path, data),
  }
  await plugin.activate(ctx)
  t.after(() => {
    plugin.deactivate()
    delete globalThis.document
  })
  return { ctx, db, files, nodes, getMenu: () => menu }
}

test('GitHub 子目录、分支、文件链接都保留明确的路径', () => {
  const repo = { owner: 'a', repo: 'b', branch: 'main' }
  for (const input of ['a/b/纸张@main', 'https://github.com/a/b/tree/main/%E7%BA%B8%E5%BC%A0']) {
    assert.deepEqual(plugin.parseGithubInput(input), { ...repo, path: '纸张' })
  }
  const file = plugin.parseGithubInput('https://github.com/a/b/blob/main/p/style.css?raw=1')
  assert.deepEqual(file, { ...repo, path: 'p/style.css' })
  assert.equal(plugin.parseGithubInput(''), null)
})

test('目录下载先读取清单，文件不存在才回退，限流时保留状态码', async t => {
  const { ctx } = await setup(t)
  const urls = []
  const g = plugin.parseGithubInput('a/b/p')
  ctx.http = { fetch: async url => {
    urls.push(url)
    return new Response(url.endsWith('theme.json') ? '{"main":"css/a.css"}' : theme.rawCss)
  } }
  assert.equal((await plugin.downloadGithubTheme(g, ['main'], 'p')).rawCss, theme.rawCss)
  assert.equal(urls[1], 'https://raw.githubusercontent.com/a/b/main/p/css/a.css')
  ctx.http.fetch = async () => new Response('', { status: 429 })
  await assert.rejects(plugin.downloadGithubTheme(g, ['main'], 'p'), /429/)
})

test('主题 ID、资源和入口文件不能跳出包目录', async t => {
  const { files } = await setup(t)
  for (const id of ['..', 'a/b', 'a\\b', 'a:', '__proto__', 'constructor', 'COM1', 'x.']) {
    await assert.rejects(plugin.installTheme({ ...theme, manifest: { id } }), /ID/)
  }
  files.set('/input/theme.json', '{"main":"../x.css"}')
  await assert.rejects(plugin.installFromLocal('/input/theme.json'), /路径无效/)
  files.set('/input/p.css', 'a { background:url("../outside.png") }')
  await assert.rejects(plugin.installFromLocal('/input/p.css'), /路径无效/)
  assert.equal(files.size, 2)
})

test('只有引用的本地资源会被复制，含空格的图片能随主题加载', async t => {
  const { files, nodes } = await setup(t)
  files.set('/input/test.css', '.container { background:url("./assets/a b.png") }')
  files.set('/input/assets/a b.png', Uint8Array.of(1, 2, 3))
  files.set('/input/unrelated.png', Uint8Array.of(4, 5))
  await plugin.installFromLocal('/input/test.css')
  assert.ok(files.has(root + '/test/assets/a b.png'))
  assert.ok(!files.has(root + '/test/unrelated.png'))
  await plugin.applyThemeById('test')
  assert.match([...nodes.values()][0].textContent, /data:image\/png;base64,AQID/)
})

test('自定义样式跨重启还原，图片共享，透明度为零有效，换行格式不影响解析', () => {
  const baseCss = '/* @id paper */\n.container { --bg: #fffadd; }'
  const read = { bg: '#223344', fg: '#ffffff', image: 'data:image/png;base64,AQID', opacity: 0, fit: 'cover', position: 'center' }
  const areas = { read, edit: { ...read }, wysiwyg: { ...read }, h2: { fg: '#cceeff' } }
  const css = plugin.makeCustomCss(baseCss, '原版 */ 纸张', areas)
  assert.equal(css.match(/base64,/g).length, 1)
  assert.match(css, /--fmtm-image-edit:var\(--fmtm-image-read\)/)
  const saved = '/* @id custom-1 */\n' + css.replaceAll('\n', '\r\n')
  assert.equal(plugin.parseCssMeta(saved).id, 'custom-1')
  const parsed = plugin.parseCustomCss(saved)
  assert.deepEqual(parsed.areas, areas)
  assert.equal(parsed.baseName, '原版 */ 纸张')
  assert.equal(parsed.baseCss.replaceAll('\r\n', '\n'), baseCss)
  assert.deepEqual(plugin.themePalette(css).slice(0, 2), ['#223344', '#ffffff'])
})

test('每个区域都能单独生成图片和文字样式，非法配置被排除', () => {
  for (const key of Object.keys(plugin.AREAS)) {
    const values = { fg: '#445566', bg: '#ffffff', image: 'data:image/png;base64,AQID', opacity: 80, fit: 'contain', position: 'center' }
    const css = plugin.makeCustomCss('', '默认', { [key]: values })
    assert.ok(css.includes('var(--fmtm-image-' + key + ')'))
    assert.ok(css.includes('color:#445566'))
    assert.deepEqual(plugin.parseCustomCss(css).areas[key], values)
  }
  const style = '/* @flymd-custom {"baseName":"a","areas":{"evil":{"fg":"#ffffff"},"read":{"fg":"red;}"}}} */'
  assert.deepEqual(plugin.parseCustomCss(style).areas, {})
})

test('索引仅保留色样和展示字段，不允许从在线目录指定本地路径', () => {
  const item = { name: '示例', author: '甲', version: '1', description: '乙', palette: Array(4).fill('#abcdef') }
  const data = { first: { ...item, file: 'x' }, '../second': item, bad: { ...item, palette: ['red'] } }
  assert.deepEqual(plugin.readCatalog(JSON.stringify(data)), { first: item })
})

test('源码行号、当前行与编辑器可独立设置，保存和再编辑均保留三种行号颜色', () => {
  const gutter = { bg: '#e9dfcd', fg: '#795537', border: '#983810' }
  const edit = { fg: '#273a51', border: '#157a6e' }
  const css = plugin.makeCustomCss('', '默认', { edit, gutter })
  assert.match(css, /\.editor-gutter \{ background-color:#e9dfcd .*color:#795537 !important/)
  assert.match(css, /\.editor-gutter \.editor-line-number\.active \{ color:#983810 !important/)
  assert.match(css, /\.editor \{ color:#273a51 !important; caret-color:#157a6e !important/)
  assert.deepEqual(plugin.parseCustomCss(css).areas, { edit, gutter })
})

test('主题下载超时提供重试提示，失败后可以重新加载', async t => {
  const { ctx } = await setup(t)
  const repo = plugin.parseGithubInput('owner/repo')
  ctx.http = { fetch: async (url, options) => {
    assert.ok(options.signal instanceof AbortSignal)
    throw new DOMException('请求超时', 'TimeoutError')
  } }
  await assert.rejects(plugin.downloadGithubTheme(repo, ['main'], 'theme.css'), /下载超时/)
  ctx.http.fetch = async () => new Response(theme.rawCss)
  assert.equal((await plugin.downloadGithubTheme(repo, ['main'], 'theme.css')).rawCss, theme.rawCss)
})

test('在线资源按 CSS 所在子目录下载一次，安装后断网也能使用，分类随主题保留', async t => {
  const { ctx, files, db, nodes } = await setup(t)
  const urls = []
  ctx.http = { fetch: async url => {
    urls.push(url)
    if (url.endsWith('/theme.json')) {
      return new Response(JSON.stringify({ id: 'gala', name: '春晚', main: 'art/style.css', category: '新春特辑' }))
    }
    if (url.endsWith('.css')) {
      return new Response('h1{background:url("./灯 笼.png")}h2{background-image:url("./灯 笼.png")}')
    }
    return new Response(Uint8Array.of(1, 2, 3))
  } }
  const pack = await plugin.downloadGithubTheme(plugin.parseGithubInput('test/list/gala'), ['main'], 'gala')
  assert.equal(urls.length, 3)
  assert.equal(decodeURIComponent(urls.at(-1)), 'https://raw.githubusercontent.com/test/list/main/gala/art/灯 笼.png')
  await plugin.installTheme(pack)
  ctx.http.fetch = async () => { throw new Error('离线') }
  await plugin.applyThemeById('gala')
  assert.equal(db.themesIndex.gala.category, '新春特辑')
  assert.equal(JSON.parse(files.get(root + '/gala/theme.json')).category, '新春特辑')
  assert.equal([...nodes.values()][0].textContent.match(/data:image\/png;base64,AQID/g).length, 2)
})

test('网络主题的图片越界、缺失或过大时阻止残缺安装', async t => {
  const { ctx, db } = await setup(t)
  const repo = plugin.parseGithubInput('test/list')
  let rel = '../outside.png'
  let status = 404
  const urls = []
  ctx.http = { fetch: async url => {
    urls.push(url)
    if (url.endsWith('.css')) return new Response('h1{background:url("' + rel + '")}')
    return new Response('x', { status, headers: { 'Content-Length': '30000000' } })
  } }
  await assert.rejects(plugin.downloadGithubTheme(repo, ['main'], 'style.css'), /路径无效/)
  assert.equal(urls.length, 1)
  rel = 'poster.png'
  await assert.rejects(plugin.downloadGithubTheme(repo, ['main'], 'style.css'), /404/)
  status = 200
  await assert.rejects(plugin.downloadGithubTheme(repo, ['main'], 'style.css'), /24 MB/)
  assert.equal(db.themesIndex, undefined)
})

test('新版主题索引读入分类，老版索引仍可用', () => {
  const meta = { name: '海棠', version: '1', author: '测试', description: '浅色', palette: Array(4).fill('#aabbcc') }
  const input = { old: meta, flower: { ...meta, category: '二十四节气' }, invalid: { ...meta, category: [] } }
  const result = plugin.readCatalog(JSON.stringify(input))
  assert.deepEqual(result.old, meta)
  assert.equal(result.flower.category, '二十四节气')
  assert.equal(result.invalid.category, undefined)
})

test('安装、切换、重启、卸载和菜单同步，不改写原主题', async t => {
  const { ctx, db, files, nodes, getMenu } = await setup(t)
  const children = getMenu().children
  await plugin.installTheme(theme)
  const values = { read: { bg: '#112233' } }
  const rawCss = plugin.makeCustomCss(theme.rawCss, '纸张', values)
  await plugin.installTheme({ rawCss, sourceLabel: 'custom', manifest: { id: 'mine', name: '<我的>' } })
  assert.equal(children.find(item => item.id === 'mine').label, '&lt;我的&gt;')
  await Promise.all([plugin.applyThemeById('paper'), plugin.applyThemeById('mine')])
  assert.equal(db.currentThemeId, 'mine')
  assert.equal(children.find(item => item.id === 'mine').note, '✓')
  assert.doesNotMatch(files.get(root + '/paper/style.css'), /112233/)
  await plugin.uninstallTheme('paper')
  plugin.deactivate()
  assert.equal(nodes.size, 0)
  await plugin.activate(ctx)
  assert.match([...nodes.values()][0].textContent, /112233/)
  await plugin.uninstallTheme('mine')
  assert.equal(db.currentThemeId, null)
  assert.equal(nodes.size, 0)
  assert.ok(!getMenu().children.some(item => item.id === 'mine'))
})

test('拒绝覆盖、写入中断、文件丢失和删除失败都不能虚报成功', async t => {
  const { ctx, files, db, nodes } = await setup(t)
  await plugin.installTheme(theme)
  await plugin.applyThemeById('paper')
  const previous = new Map(files)
  ctx.ui.confirm = async () => false
  assert.equal(await plugin.installTheme({ ...theme, rawCss: 'a{}' }), null)
  let shouldFail = true
  const write = ctx.writeTextFile
  ctx.writeTextFile = async (path, text) => {
    if (path.endsWith('theme.json') && shouldFail) {
      shouldFail = false
      throw new Error('写入中断')
    }
    return write(path, text)
  }
  await assert.rejects(plugin.installTheme({ ...theme, rawCss: 'b{}', overwrite: true }), /写入中断/)
  assert.deepEqual(files, previous)
  db.themesIndex.missing = { name: '缺失' }
  await assert.rejects(plugin.applyThemeById('missing'), /丢失/)
  assert.equal([...nodes.values()][0].dataset.themeId, 'paper')
  ctx.removePath = async () => false
  await assert.rejects(plugin.uninstallTheme('paper'), /无法删除/)
  assert.equal(db.currentThemeId, 'paper')
  assert.equal(db.themesIndex.paper.name, '纸张')
})

test('存储静默失败时不应用新主题，也不错误移除旧主题', async t => {
  const { ctx, db, files, nodes } = await setup(t)
  await plugin.installTheme(theme)
  ctx.storage.set = async () => {}
  await assert.rejects(plugin.applyThemeById('paper'), /无法保存/)
  assert.equal(nodes.size, 0)
  await assert.rejects(plugin.uninstallTheme('paper'), /索引/)
  assert.ok(files.has(root + '/paper/style.css'))
  assert.ok(db.themesIndex.paper)
})

test('Windows 旧主题仍可恢复，新主题不会落入公共用户目录', async t => {
  const { ctx, db, files, nodes } = await setup(t)
  plugin.deactivate()
  const legacy = 'C:/Users/Public/com.flymd/flymd/themes'
  const base = 'C:/Users/Test/AppData/Local/com.flymd/flymd'
  const old = legacy + '/paper/style.css'
  db.themesIndex = { paper: { name: '旧版' } }
  db.currentThemeId = 'paper'
  files.set(old, theme.rawCss)
  const normal = path => path.replace(/\\/g, '/')
  ctx.exists = async path => normal(path) === legacy || files.has(normal(path))
  ctx.readTextFile = async path => files.get(normal(path))
  ctx.writeTextFile = async (path, value) => files.set(normal(path), value)
  ctx.getPluginDataDir = async () => { throw new Error('未打开笔记库') }
  ctx.getAssetUrl = name => 'http://asset.localhost/' + encodeURIComponent(base + '/plugins/theme-manager/' + name)
  await plugin.activate(ctx)
  assert.equal([...nodes.values()][0].dataset.themeId, 'paper')
  await plugin.installTheme({ ...theme, manifest: { id: 'mine' } })
  assert.ok(files.has(base + '/themes/mine/style.css'))
  assert.equal(files.get(old), theme.rawCss)
  assert.ok(!files.has(legacy + '/mine/style.css'))
})

test('覆盖中断时恢复旧 CSS、清单及已经替换的图片', async t => {
  const { ctx, files } = await setup(t)
  files.set('/input/a.css', '.container { background:url(one.png),url(two.png) }')
  files.set('/input/one.png', Uint8Array.of(3))
  files.set('/input/two.png', Uint8Array.of(4))
  await plugin.installFromLocal('/input/a.css')
  files.set('/input/one.png', Uint8Array.of(5))
  const original = new Map(files)
  const write = ctx.writeFileBinary
  let failed = false
  ctx.writeFileBinary = async (path, bytes) => {
    if (!failed && path.endsWith('two.png')) {
      failed = true
      throw new Error('第二张图片写入失败')
    }
    return write(path, bytes)
  }
  await assert.rejects(plugin.installFromLocal('/input/a.css'), /第二张图片写入失败/)
  assert.deepEqual(files, original)
})

test('随附的云间书房示例可继续调图，三种写作模式共享同一份背景', async () => {
  const css = await readFile(new URL('../examples/cloud-study.css', import.meta.url), 'utf8')
  const { baseName, areas } = plugin.parseCustomCss(css)
  assert.equal(plugin.parseCssMeta(css).id, 'cloud-study')
  assert.equal(baseName, '雾山青')
  assert.equal(areas.read.opacity, 38)
  assert.equal(areas.read.position, 'right bottom')
  assert.match(areas.read.image, /^data:image\/webp;base64,/)
  assert.equal(areas.edit.image, areas.read.image)
  assert.equal(areas.wysiwyg.image, areas.read.image)
})
