import path from 'node:path'
import type { Element, FileFacts, Member, NameRef, RawImport, Visibility } from '../core/model.js'
import { getParser, line, endLine, walk, namedChildren, firstOfType, descendantsOfType, type Node } from './treesitter.js'

const DECISIONS = new Set(['if_expression', 'while_expression', 'for_expression', 'try_expression'])

/**
 * McCabe: 1 + `if` / `while` / `for` + each `match` arm except a bare `_` + `&&` / `||` + `let ... else`
 * + each `?`, which returns early on error the way Go's `if err != nil { return err }` does.
 */
export function rsComplexity(node: Node): number {
  let cc = 1
  walk(node, (n) => {
    if (DECISIONS.has(n.type)) cc++
    else if (n.type === 'let_declaration') {
      if (n.childForFieldName('alternative')) cc++
    } else if (n.type === 'match_arm') {
      if (n.childForFieldName('pattern')?.text !== '_') cc++
    } else if (n.type === 'binary_expression') {
      const op = n.childForFieldName('operator')?.type
      if (op === '&&' || op === '||') cc++
    }
  })
  return cc
}

/** Integration tests, benches and examples live in their own crate targets. */
export const isRsTestFile = (p: string): boolean => /(^|\/)(tests|benches)\//.test(p)

/** Attributes stacked directly above an item. */
function attributes(node: Node): string[] {
  const out: string[] = []
  for (let prev = node.previousNamedSibling; prev?.type === 'attribute_item'; prev = prev.previousNamedSibling) out.push(prev.text)
  return out
}

/** `#[cfg(test)] mod tests` and `#[test] fn` are test code: no metrics, no edges. */
const isTestItem = (node: Node) => attributes(node).some((a) => /^#\[(cfg\(test\)|test|tokio::test)[\]()]/.test(a.replace(/\s+/g, '')))

const visibilityOf = (node: Node): Visibility => (firstOfType(node, 'visibility_modifier') ? 'public' : 'private')

/** Flatten a `use` tree into full paths: `use a::{b, c::d as e}` gives `a::b` and `a::c::d` (alias e). */
function usePaths(node: Node, prefix: string, out: { path: string; alias?: string }[]) {
  const join = (p: string) => (prefix ? `${prefix}::${p}` : p)
  switch (node.type) {
    case 'scoped_use_list': {
      const path = node.childForFieldName('path')?.text
      const list = node.childForFieldName('list')
      const next = path ? join(path) : prefix
      for (const c of list ? namedChildren(list) : []) usePaths(c, next, out)
      return
    }
    case 'use_list':
      for (const c of namedChildren(node)) usePaths(c, prefix, out)
      return
    case 'use_as_clause': {
      const path = node.childForFieldName('path')?.text
      if (path) out.push({ path: join(path), alias: node.childForFieldName('alias')?.text })
      return
    }
    case 'use_wildcard': {
      const inner = namedChildren(node)[0]
      out.push({ path: join((inner ? inner.text : '') + '::*').replace(/^::/, '') })
      return
    }
    default:
      out.push({ path: join(node.text) })
  }
}

function collectImports(root: Node, out: RawImport[]) {
  for (const use of descendantsOfType(root, 'use_declaration')) {
    if (insideTest(use)) continue
    const arg = use.childForFieldName('argument')
    if (!arg) continue
    const paths: { path: string; alias?: string }[] = []
    usePaths(arg, '', paths)
    // `pub use` (any visibility) re-exports: the resolver follows it, like a TS barrel.
    const kind = firstOfType(use, 'visibility_modifier') ? 'reexport' : 'import'
    for (const { path, alias } of paths) {
      const name = path.split('::').pop() ?? path
      out.push({ spec: path, names: [name], aliases: alias ? { [alias]: name } : undefined, kind, line: line(use) })
    }
  }
  for (const ext of descendantsOfType(root, 'extern_crate_declaration')) {
    const name = ext.childForFieldName('name')?.text
    if (name) out.push({ spec: name, names: ['*'], kind: 'import', line: line(ext) })
  }
}

function insideTest(node: Node): boolean {
  for (let p = node.parent; p; p = p.parent) if ((p.type === 'mod_item' || p.type === 'function_item') && isTestItem(p)) return true
  return false
}

/** Last plain type name of a type node: `Svc`, `Svc<T>`, `crate::a::Svc` all give `Svc`. */
function typeName(node: Node | null): string | null {
  if (!node) return null
  if (node.type === 'type_identifier') return node.text
  const ids = descendantsOfType(node, 'type_identifier')
  return node.type === 'generic_type' ? (ids[0]?.text ?? null) : (ids[ids.length - 1]?.text ?? null)
}

function func(node: Node, kind: Member['kind'], visibility: Visibility): Member | null {
  const name = node.childForFieldName('name')?.text
  if (!name) return null
  const params = node.childForFieldName('parameters')
  return {
    name,
    kind,
    visibility,
    start: line(node),
    end: endLine(node),
    cc: rsComplexity(node),
    arity: params ? params.namedChildren.filter((c) => c?.type === 'parameter').length : 0,
  }
}

interface Ctx {
  elements: Map<string, Element>
  moduleMembers: Member[]
  refs: NameRef[]
}

function typeElement(ctx: Ctx, name: string, kind: Element['kind'], node: Node | null): Element {
  let el = ctx.elements.get(name)
  if (!el) {
    el = { name, kind, start: node ? line(node) : 0, end: node ? endLine(node) : 0, exported: node ? visibilityOf(node) === 'public' : true, members: [] }
    ctx.elements.set(name, el)
  } else if (node) {
    Object.assign(el, { kind, start: line(node), end: endLine(node), exported: visibilityOf(node) === 'public' })
  }
  return el
}

const ITEM_KINDS: Record<string, Element['kind']> = {
  struct_item: 'struct',
  union_item: 'struct',
  enum_item: 'enum',
  trait_item: 'interface',
  type_item: 'type',
}

function items(list: Node, ctx: Ctx) {
  for (const item of namedChildren(list)) {
    if (isTestItem(item)) continue
    const kind = ITEM_KINDS[item.type]
    if (kind) {
      const name = item.childForFieldName('name')?.text
      if (!name) continue
      const el = typeElement(ctx, name, kind, item)
      if (item.type === 'trait_item') {
        el.abstract = true
        const body = item.childForFieldName('body')
        for (const fn of body ? childrenFns(body) : []) {
          const m = func(fn, 'method', 'public')
          if (m) el.members.push(m)
        }
      }
      const fields = item.childForFieldName('body')
      if (fields && kind === 'struct') {
        for (const t of descendantsOfType(fields, 'type_identifier')) if (t.text !== name) ctx.refs.push({ from: name, kind: 'association', target: t.text, line: line(t) })
      }
    } else if (item.type === 'impl_item') {
      const owner = typeName(item.childForFieldName('type'))
      if (!owner) continue
      const trait = typeName(item.childForFieldName('trait'))
      const el = typeElement(ctx, owner, 'struct', null)
      if (trait) ctx.refs.push({ from: owner, kind: 'implements', target: trait, line: line(item) })
      const body = item.childForFieldName('body')
      for (const fn of body ? childrenFns(body) : []) {
        const m = func(fn, 'method', trait ? 'public' : visibilityOf(fn))
        if (m) el.members.push(m)
      }
    } else if (item.type === 'function_item') {
      const m = func(item, 'function', visibilityOf(item))
      if (m) ctx.moduleMembers.push(m)
    } else if (item.type === 'mod_item') {
      const body = item.childForFieldName('body')
      if (body) items(body, ctx)
    }
  }
}

const childrenFns = (body: Node) => namedChildren(body).filter((c) => c.type === 'function_item' && !isTestItem(c))

/** The directory a file's child modules live in: `src/a.rs` -> `src/a`, `src/lib.rs` or `src/a/mod.rs` -> its folder. */
function childDir(relPath: string): string {
  const dir = path.posix.dirname(relPath)
  const base = path.posix.basename(relPath, '.rs')
  const ownsDir = ['lib', 'main', 'mod'].includes(base) || path.posix.basename(dir) === 'bin'
  return ownsDir ? dir : path.posix.join(dir, base)
}

/**
 * Out-of-line `#[cfg(test)] mod tests;` declarations, as the files they load: `tests.rs` or `tests/mod.rs`
 * under the file's child directory (and any enclosing inline `mod a { }`), or a `#[path = "..."]` override.
 */
function testModuleFiles(root: Node, relPath: string): string[] {
  const out: string[] = []
  for (const mod of descendantsOfType(root, 'mod_item')) {
    const name = mod.childForFieldName('name')?.text
    if (!name || mod.childForFieldName('body') || !isTestItem(mod)) continue
    const custom = attributes(mod)
      .map((a) => a.match(/^#\[\s*path\s*=\s*"([^"]+)"\s*\]$/)?.[1])
      .find(Boolean)
    if (custom) {
      out.push(path.posix.normalize(path.posix.join(path.posix.dirname(relPath), custom)))
      continue
    }
    const inline: string[] = []
    for (let p = mod.parent; p; p = p.parent) if (p.type === 'mod_item') inline.unshift(p.childForFieldName('name')?.text ?? '')
    const base = path.posix.join(childDir(relPath), ...inline, name)
    out.push(`${base}.rs`, `${base}/mod.rs`)
  }
  return out
}

/** Module element name: `src/a/mod.rs` is `a`, `src/lib.rs` is `lib`, `src/a/b.rs` is `b`. */
function moduleName(relPath: string): string {
  const parts = relPath.split('/')
  const base = (parts.pop() ?? relPath).replace(/\.rs$/, '')
  return base === 'mod' && parts.length ? parts[parts.length - 1] : base
}

export async function extractRust(relPath: string, source: string, hash: string): Promise<FileFacts> {
  const parser = await getParser('rust')
  const tree = parser.parse(source)
  if (!tree) throw new Error('parse failed: ' + relPath)
  const root = tree.rootNode
  const ctx: Ctx = { elements: new Map(), moduleMembers: [], refs: [] }
  const imports: RawImport[] = []
  collectImports(root, imports)
  items(root, ctx)

  const all = [...ctx.elements.values()]
  for (const el of all) {
    if (el.start === 0 && el.members.length) {
      el.start = Math.min(...el.members.map((m) => m.start))
      el.end = Math.max(...el.members.map((m) => m.end))
    }
  }
  const elements = all.filter((el) => el.start > 0)
  if (ctx.moduleMembers.length || !elements.length) {
    elements.unshift({ name: moduleName(relPath), kind: 'module', start: 1, end: endLine(root), exported: true, members: ctx.moduleMembers })
  }
  return {
    path: relPath,
    lang: 'rust',
    hash,
    loc: source.split('\n').length,
    isTest: isRsTestFile(relPath),
    testModules: testModuleFiles(root, relPath),
    elements,
    imports,
    refs: ctx.refs,
    parseError: root.hasError || undefined,
  }
}
