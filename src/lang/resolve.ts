import path from 'node:path'
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { ResolverFactory } from 'oxc-resolver'
import YAML from 'yaml'
import type { FileFacts, Lang, RawImport } from '../core/model.js'
import { goModules, toRepoPath, type GoModule } from './gomod.js'

/** Resolves a RawImport from a file to repo-relative file paths and/or `ext:<pkg>` ids. */
export interface ImportResolver {
  resolve(fromFile: string, imp: RawImport): string[]
  /**
   * Whether the import names something in this repo, so `bmu doctor` can count the ones that did not
   * resolve. Languages whose local imports look local by syntax alone (TS, Python) leave it out.
   */
  isLocal?(fromFile: string, imp: RawImport): boolean
  /**
   * Whether this import of `target` is a dependency between modules. Default yes. A Rust module that
   * re-exports one of its own descendants only renames it: users of the name already resolve through to
   * the defining file, and the edge would close a false cycle with the child that uses its parent.
   */
  linksModules?(fromFile: string, imp: RawImport, target: string): boolean
}

const ASSET = /\.(css|scss|sass|less|svg|png|jpe?g|gif|webp|ico|json|md|mdx|html|txt|woff2?|ttf|wasm|graphql|gql|yaml|yml)(\?.*)?$/i
const TS_EXT = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']

const toPosix = (p: string) => p.split(path.sep).join('/')

function packageNameOf(spec: string): string {
  if (spec.startsWith('node:')) return 'node'
  const parts = spec.split('/')
  return spec.startsWith('@') && parts.length > 1 ? `${parts[0]}/${parts[1]}` : parts[0]
}

interface WorkspacePkg {
  name: string
  dir: string // repo-relative
  exports?: unknown
}

function readJson(file: string): any {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

/** Discover JS workspace packages (pnpm-workspace.yaml / package.json workspaces) from the list of package.json files. */
function workspacePackages(root: string, files: Set<string>): Map<string, WorkspacePkg> {
  const out = new Map<string, WorkspacePkg>()
  for (const f of files) {
    if (!f.endsWith('package.json') || f.includes('node_modules/')) continue
    const pj = readJson(path.join(root, f))
    if (!pj?.name) continue
    out.set(pj.name, { name: pj.name, dir: path.posix.dirname(f) === '.' ? '' : path.posix.dirname(f), exports: pj.exports })
  }
  // also include package.json files that are not tracked in the file list but listed in pnpm-workspace
  const ws = path.join(root, 'pnpm-workspace.yaml')
  if (existsSync(ws)) {
    try {
      YAML.parse(readFileSync(ws, 'utf8'))
    } catch {
      /* ignore */
    }
  }
  return out
}

function pickExportTarget(entry: unknown): string | null {
  if (typeof entry === 'string') return entry
  if (entry && typeof entry === 'object') {
    for (const k of ['source', 'development', 'import', 'module', 'default', 'require', 'types']) {
      const v = (entry as Record<string, unknown>)[k]
      const t = pickExportTarget(v)
      if (t) return t
    }
  }
  return null
}

export class TsResolver implements ImportResolver {
  private factory: ResolverFactory
  private files: Set<string>
  private workspace: Map<string, WorkspacePkg>
  private cache = new Map<string, string[]>()
  constructor(private root: string, files: Iterable<string>) {
    try {
      this.root = realpathSync(root)
    } catch {
      /* keep */
    }
    this.files = new Set(files)
    this.factory = new ResolverFactory({
      tsconfig: 'auto',
      extensions: [...TS_EXT, '.json', '.d.ts'],
      extensionAlias: { '.js': ['.ts', '.tsx', '.js', '.jsx'], '.mjs': ['.mts', '.mjs'], '.cjs': ['.cts', '.cjs'] },
      conditionNames: ['source', 'development', 'import', 'require', 'node', 'default', 'types'],
      mainFields: ['source', 'module', 'main', 'types'],
      symlinks: true,
    })
    this.workspace = workspacePackages(root, this.files)
  }

  /** Map a path inside the repo (maybe a build output) to a tracked source file. */
  private toSource(rel: string): string | null {
    if (this.files.has(rel) && !/\.d\.[cm]?ts$/.test(rel)) return rel
    const candidates: string[] = []
    const stripped = rel.replace(/\.d\.[cm]?ts$/, '').replace(/\.[cm]?jsx?$/, '').replace(/\.[cm]?tsx?$/, '')
    const variants = [stripped]
    for (const d of ['/dist/', '/build/', '/lib/', '/out/', '/esm/', '/cjs/']) {
      if (stripped.includes(d)) variants.push(stripped.replace(d, '/src/'))
      if (stripped.startsWith(d.slice(1))) variants.push('src/' + stripped.slice(d.length - 1))
    }
    for (const v of variants) for (const e of ['.ts', '.tsx', '.mts', '.js', '.jsx', '/index.ts', '/index.tsx', '/index.js']) candidates.push(v + e)
    return candidates.find((c) => this.files.has(c)) ?? null
  }

  private resolveWorkspace(spec: string): string | null {
    const name = packageNameOf(spec)
    const pkg = this.workspace.get(name)
    if (!pkg) return null
    const sub = spec.slice(name.length) // '' or '/x'
    const key = sub ? '.' + sub : '.'
    let target: string | null = null
    const exp = pkg.exports
    if (exp && typeof exp === 'object' && !Array.isArray(exp)) {
      const map = exp as Record<string, unknown>
      if (key in map) target = pickExportTarget(map[key])
      else if (!Object.keys(map).some((k) => k.startsWith('.'))) target = key === '.' ? pickExportTarget(map) : null
      else {
        for (const [k, v] of Object.entries(map)) {
          if (k.includes('*')) {
            const [pre, post] = k.split('*')
            if (key.startsWith(pre) && key.endsWith(post)) {
              const t = pickExportTarget(v)
              if (t) target = t.replace('*', key.slice(pre.length, key.length - post.length))
            }
          }
        }
      }
    } else if (typeof exp === 'string' && key === '.') target = exp
    const base = pkg.dir ? pkg.dir + '/' : ''
    if (target) return this.toSource(path.posix.normalize(base + target.replace(/^\.\//, '')))
    return this.toSource(path.posix.normalize(base + (sub ? sub.slice(1) : 'src/index')))
  }

  resolve(fromFile: string, imp: RawImport): string[] {
    const spec = imp.spec
    if (ASSET.test(spec)) return []
    const key = fromFile + '\0' + spec
    const hit = this.cache.get(key)
    if (hit) return hit
    let out: string[] = []
    const abs = path.join(this.root, fromFile)
    const r = this.factory.resolveFileSync(abs, spec)
    if (r.builtin) out = ['ext:node']
    else if (r.path) {
      const rel = toPosix(path.relative(this.root, r.path))
      if (!rel.startsWith('..') && !rel.includes('node_modules/')) {
        const src = this.toSource(rel)
        out = src ? [src] : []
      } else {
        const ws = spec.startsWith('.') ? null : this.resolveWorkspace(spec)
        out = ws ? [ws] : spec.startsWith('.') ? [] : ['ext:' + packageNameOf(spec)]
      }
    } else if (!spec.startsWith('.') && !spec.startsWith('/')) {
      const ws = this.resolveWorkspace(spec)
      out = ws ? [ws] : ['ext:' + packageNameOf(spec)]
    }
    this.cache.set(key, out)
    return out
  }
}

/** Python: module index over source roots. */
export class PyResolver implements ImportResolver {
  private modules = new Map<string, string>() // dotted module -> file
  private fileModule = new Map<string, string>() // file -> dotted module
  constructor(private root: string, files: Iterable<string>, roots?: string[]) {
    const py = [...files].filter((f) => f.endsWith('.py'))
    const rootSet = new Set<string>(roots ?? [])
    // discover roots from pyproject files
    for (const f of [...files].filter((x) => x.endsWith('pyproject.toml'))) {
      const dir = path.posix.dirname(f) === '.' ? '' : path.posix.dirname(f)
      const pre = dir ? dir + '/' : ''
      rootSet.add(dir)
      if (py.some((p) => p.startsWith(pre + 'src/'))) rootSet.add(pre + 'src')
      try {
        const txt = readFileSync(path.join(root, f), 'utf8')
        const m = txt.match(/pythonpath\s*=\s*\[([^\]]*)\]/)
        if (m) for (const s of m[1].matchAll(/["']([^"']+)["']/g)) rootSet.add(path.posix.normalize(pre + s[1]).replace(/^\.$/, ''))
      } catch {
        /* ignore */
      }
    }
    if (!rootSet.size) rootSet.add('')
    if (py.some((p) => p.startsWith('src/'))) rootSet.add('src')
    // longest roots first so `src/app/x.py` maps to `app.x` rather than `src.app.x`
    const sorted = [...rootSet].sort((a, b) => b.length - a.length)
    for (const f of py) {
      for (const r of sorted) {
        const pre = r ? r + '/' : ''
        if (r && !f.startsWith(pre)) continue
        let mod = f.slice(pre.length).replace(/\.py$/, '').split('/').join('.')
        mod = mod.replace(/(^|\.)__init__$/, '')
        if (!mod) continue
        if (!this.modules.has(mod)) this.modules.set(mod, f)
        if (!this.fileModule.has(f)) this.fileModule.set(f, mod)
      }
    }
  }

  moduleOf(file: string) {
    return this.fileModule.get(file)
  }

  private lookup(mod: string): string | null {
    return this.modules.get(mod) ?? null
  }

  resolve(fromFile: string, imp: RawImport): string[] {
    let base = imp.spec
    if (imp.level && imp.level > 0) {
      const cur = this.fileModule.get(fromFile) ?? ''
      const isPkg = fromFile.endsWith('__init__.py')
      const parts = cur ? cur.split('.') : []
      const pkgParts = isPkg ? parts : parts.slice(0, -1)
      const up = pkgParts.slice(0, Math.max(0, pkgParts.length - (imp.level - 1)))
      base = [...up, ...(imp.spec ? [imp.spec] : [])].join('.')
    }
    const out = new Set<string>()
    // from base import name -> submodule base.name if it exists
    for (const n of imp.names) {
      if (n === '*') continue
      const f = this.lookup(base ? `${base}.${n}` : n)
      if (f) out.add(f)
    }
    if (!out.size || imp.names.some((n) => !this.lookup(base ? `${base}.${n}` : n))) {
      let m = base
      while (m) {
        const f = this.lookup(m)
        if (f) {
          out.add(f)
          break
        }
        m = m.includes('.') ? m.slice(0, m.lastIndexOf('.')) : ''
      }
      if (!out.size && base && !imp.level) out.add('ext:' + base.split('.')[0])
    }
    out.delete(fromFile)
    return [...out]
  }
}

/** Elixir: global module-name index from FileFacts.defines. */
export class ExResolver implements ImportResolver {
  private modules = new Map<string, string>()
  constructor(facts: Iterable<FileFacts>) {
    for (const f of facts) for (const m of f.defines ?? []) if (!this.modules.has(m) || !f.isTest) this.modules.set(m, f.path)
  }
  fileOf(mod: string) {
    return this.modules.get(mod)
  }
  resolve(fromFile: string, imp: RawImport): string[] {
    let m = imp.spec
    while (m) {
      const f = this.modules.get(m)
      if (f) return f === fromFile ? [] : [f]
      m = m.includes('.') ? m.slice(0, m.lastIndexOf('.')) : ''
    }
    // externals: only keep compile-time deps (use/import/require) to avoid noise
    return imp.kind === 'compile-time' ? ['ext:' + imp.spec.split('.')[0]] : []
  }
}

const dirOf = (f: string) => (path.posix.dirname(f) === '.' ? '' : path.posix.dirname(f))
const under = (dir: string, f: string) => !dir || f.startsWith(dir + '/')

function readText(root: string, rel: string): string {
  try {
    return readFileSync(path.join(root, rel), 'utf8')
  } catch {
    return ''
  }
}

/** Go: an import path names a package directory; go.mod `module` lines map paths to directories. */
export class GoResolver implements ImportResolver {
  private modules: GoModule[]
  private packages = new Map<string, string[]>() // directory -> non-test .go files
  constructor(root: string, files: Iterable<string>) {
    const all = [...files]
    this.modules = goModules(root, all)
    for (const f of all) {
      if (!f.endsWith('.go') || f.endsWith('_test.go')) continue
      const list = this.packages.get(dirOf(f)) ?? []
      list.push(f)
      this.packages.set(dirOf(f), list)
    }
  }

  isLocal(_fromFile: string, imp: RawImport): boolean {
    return toRepoPath(this.modules, imp.spec) !== null
  }

  resolve(fromFile: string, imp: RawImport): string[] {
    const dir = toRepoPath(this.modules, imp.spec)
    if (dir !== null) return (this.packages.get(dir) ?? []).filter((f) => f !== fromFile)
    const parts = imp.spec.split('/')
    return ['ext:' + (parts[0].includes('.') ? parts.slice(0, 3).join('/') : parts[0])]
  }
}

interface Crate {
  name: string
  src: string // repo-relative src dir
  modules: Map<string, string> // `a::b` -> file ('' is the crate root)
}

/** One `pub use` in a file: the name it exports (`*` for a glob) and the path it points at. */
interface Reexport {
  name: string
  spec: string
}

/** The body of a `[table]` in Cargo.toml, up to the next header. Headers start a line; values can hold `[`. */
const tomlTable = (toml: string, table: string) =>
  toml.match(new RegExp(String.raw`^\[${table}\][ \t]*(?:#.*)?$([\s\S]*?)(?=^\[|(?![\s\S]))`, 'm'))?.[1] ?? ''
const tomlName = (body: string) => body.match(/^\s*name\s*=\s*"([^"]+)"/m)?.[1]

/** The name `use` paths know the crate by: `[lib] name`, else the package name, hyphens as underscores. */
export function crateName(toml: string): string | undefined {
  return (tomlName(tomlTable(toml, 'lib')) ?? tomlName(tomlTable(toml, 'package')))?.replace(/-/g, '_')
}

/** Rust: the module tree follows the file layout under each crate's src/ (lib.rs, a.rs, a/mod.rs, a/b.rs). */
export class RustResolver implements ImportResolver {
  private crates: Crate[] = []
  private fileModule = new Map<string, { crate: Crate; path: string[] }>()
  private reexports = new Map<string, Reexport[]>()
  constructor(root: string, files: Iterable<string>, facts: FileFacts[] = []) {
    const all = [...files]
    for (const f of all.filter((x) => x === 'Cargo.toml' || x.endsWith('/Cargo.toml'))) {
      const name = crateName(readText(root, f))
      if (name) this.crates.push({ name, src: path.posix.join(dirOf(f), 'src'), modules: new Map() })
    }
    this.crates.sort((a, b) => b.src.length - a.src.length)
    for (const f of all) {
      if (!f.endsWith('.rs')) continue
      const crate = this.crates.find((c) => under(c.src, f))
      if (!crate) continue
      const rel = f.slice(crate.src.length + 1).replace(/\.rs$/, '')
      if (rel.startsWith('bin/')) continue
      const parts = rel === 'lib' || rel === 'main' ? [] : rel.split('/')
      if (parts[parts.length - 1] === 'mod') parts.pop()
      const key = parts.join('::')
      if (!crate.modules.has(key) || rel === 'lib') crate.modules.set(key, f)
      this.fileModule.set(f, { crate, path: parts })
    }
    for (const f of facts) {
      const out = f.imports
        .filter((i) => i.kind === 'reexport')
        .map((i) => ({ name: Object.keys(i.aliases ?? {})[0] ?? i.names[0], spec: i.spec }))
      if (out.length) this.reexports.set(f.path, out)
    }
  }

  linksModules(fromFile: string, imp: RawImport, target: string): boolean {
    if (imp.kind !== 'reexport') return true
    // A path that names a crate leaves this one (a lib calls itself `crate`; only its bins use its name).
    const head = imp.spec.split('::')[0]
    if (this.crates.some((c) => c.name === head)) return true
    const from = this.fileModule.get(fromFile)
    const to = this.fileModule.get(target)
    if (!from || !to || from.crate !== to.crate) return true
    const below = to.path.length > from.path.length && from.path.every((seg, i) => to.path[i] === seg)
    return !below
  }

  isLocal(_fromFile: string, imp: RawImport): boolean {
    const head = imp.spec.split('::')[0]
    return ['crate', 'self', 'super'].includes(head) || this.crates.some((c) => c.name === head)
  }

  resolve(fromFile: string, imp: RawImport): string[] {
    return this.locate(fromFile, imp.spec, new Set()).filter((f) => f !== fromFile)
  }

  /**
   * The file a path lands in. A path that ends in an item stops at the module holding it; when that
   * module only re-exports the item (`pub use error::Error` in lib.rs), follow the re-export to the
   * file that defines it, or every `use crate::Error` would close a false cycle through lib.rs.
   */
  private locate(fromFile: string, spec: string, seen: Set<string>): string[] {
    const segs = spec.split('::').filter((s) => s && s !== '*')
    const here = this.fileModule.get(fromFile)
    let crate: Crate | undefined
    let rest: string[]
    const head = segs[0]
    if (head === 'crate' && here) [crate, rest] = [here.crate, segs.slice(1)]
    else if ((head === 'self' || head === 'super') && here) {
      let base = here.path
      let i = 0
      for (; segs[i] === 'super' || segs[i] === 'self'; i++) if (segs[i] === 'super') base = base.slice(0, -1)
      ;[crate, rest] = [here.crate, [...base, ...segs.slice(i)]]
    } else if (here && here.crate.modules.has([...here.path, head].join('::'))) [crate, rest] = [here.crate, [...here.path, ...segs]]
    else {
      crate = this.crates.find((c) => c.name === head)
      if (!crate) return [`ext:${['core', 'alloc'].includes(head) ? 'std' : head}`]
      rest = segs.slice(1)
    }
    for (let n = rest.length; n >= 0; n--) {
      const file = crate.modules.get(rest.slice(0, n).join('::'))
      if (!file) continue
      if (n < rest.length) {
        const through = this.throughReexport(file, rest.slice(n), seen)
        if (through.length) return through
      }
      return [file]
    }
    return []
  }

  private throughReexport(file: string, tail: string[], seen: Set<string>): string[] {
    const key = `${file}\0${tail[0]}`
    if (seen.has(key)) return []
    seen.add(key)
    for (const r of this.reexports.get(file) ?? []) {
      if (r.name === tail[0]) return this.locate(file, [r.spec, ...tail.slice(1)].join('::'), seen)
      if (r.name !== '*') continue
      // A glob re-export only counts when the name really lives below it.
      const hit = this.locate(file, [r.spec.replace(/::\*$/, ''), ...tail].join('::'), seen)
      if (hit.length && hit[0] !== file) return hit
    }
    return []
  }
}

/**
 * The rest of a call's argument list from `start` to its closing paren. Nested calls such as
 * `.product(name:package:)` in `dependencies:` come before `path:`, so the first `)` is not the end.
 */
export function argumentsOf(text: string, start: number): string {
  let depth = 1
  let quoted = false
  let i = start
  for (; i < text.length && depth > 0; i++) {
    const c = text[i]
    if (c === '\\' && quoted) i++
    else if (c === '"') quoted = !quoted
    else if (!quoted && c === '(') depth++
    else if (!quoted && c === ')') depth--
  }
  return text.slice(start, i)
}

/** Whether a folder holds any file besides dotfiles (a C target's `.c`, `include/`, ...). */
function hasSources(root: string, dir: string): boolean {
  try {
    return readdirSync(path.join(root, dir)).some((name) => !name.startsWith('.'))
  } catch {
    return false
  }
}

/** Swift: `import X` names a module; SwiftPM targets in Package.swift map module names to directories. */
export class SwiftResolver implements ImportResolver {
  private targets = new Map<string, string>() // module -> directory
  private foreign = new Set<string>() // targets in another language
  private files: string[]
  constructor(root: string, files: Iterable<string>) {
    const all = [...files]
    this.files = all.filter((f) => f.endsWith('.swift'))
    for (const f of all.filter((x) => x === 'Package.swift' || x.endsWith('/Package.swift'))) {
      const pkg = dirOf(f)
      const text = readText(root, f)
      let scanned = 0
      for (const m of text.matchAll(/\.(executableTarget|target|testTarget|macro)\(\s*name:\s*"([^"]+)"/g)) {
        // `.target(name: "Core")` is also how a dependency on a target is written; that one sits inside
        // the declaring target's arguments and must not redeclare Core at the default path.
        if (m.index < scanned) continue
        const args = argumentsOf(text, m.index + m[0].length)
        scanned = m.index + m[0].length + args.length
        const custom = args.match(/\bpath:\s*"([^"]+)"/)?.[1]
        const dir = custom ?? `${m[1] === 'testTarget' ? 'Tests' : 'Sources'}/${m[2]}`
        this.targets.set(m[2], path.posix.join(pkg, dir))
      }
    }
    // A C or Objective-C target has sources but no Swift: outside what bmu reads, so an external, not a
    // miss. A target whose folder holds nothing at all stays local and shows up unresolved in doctor.
    for (const [name, dir] of this.targets) {
      if (!this.files.some((f) => under(dir, f)) && hasSources(root, dir)) this.foreign.add(name)
    }
  }

  isLocal(_fromFile: string, imp: RawImport): boolean {
    return this.targets.has(imp.spec) && !this.foreign.has(imp.spec)
  }

  resolve(fromFile: string, imp: RawImport): string[] {
    const dir = this.targets.get(imp.spec)
    if (dir === undefined || this.foreign.has(imp.spec)) return ['ext:' + imp.spec]
    return this.files.filter((f) => under(dir, f) && f !== fromFile)
  }
}

export function makeResolvers(root: string, files: string[], facts: FileFacts[]): Record<Lang, ImportResolver> {
  return {
    typescript: new TsResolver(root, files),
    python: new PyResolver(root, files),
    elixir: new ExResolver(facts.filter((f) => f.lang === 'elixir')),
    go: new GoResolver(root, files),
    rust: new RustResolver(root, files, facts.filter((f) => f.lang === 'rust')),
    swift: new SwiftResolver(root, files),
  }
}
