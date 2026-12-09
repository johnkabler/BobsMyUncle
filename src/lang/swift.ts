import type { Element, FileFacts, Member, NameRef, RawImport, Visibility } from '../core/model.js'
import { getParser, line, endLine, walk, namedChildren, firstOfType, descendantsOfType, type Node } from './treesitter.js'

const DECISIONS = new Set([
  'if_statement',
  'guard_statement',
  'for_statement',
  'while_statement',
  'repeat_while_statement',
  'catch_block',
  'ternary_expression',
  'conjunction_expression',
  'disjunction_expression',
])

const CONDITION_LISTS = new Set(['if_statement', 'guard_statement', 'while_statement'])

/**
 * McCabe: 1 + branches, loops, `catch`, `?:`, each non-default `case`, `&&` / `||`, and each extra
 * clause of a condition list (`if let a = x, a > 1` is two conditions, like `&&`).
 */
export function swiftComplexity(node: Node): number {
  let cc = 1
  walk(node, (n) => {
    if (DECISIONS.has(n.type)) {
      cc++
      if (CONDITION_LISTS.has(n.type)) for (const c of n.children) if (c && c.type === ',') cc++
    } else if (n.type === 'switch_entry' && !firstOfType(n, 'default_keyword')) cc++
  })
  return cc
}

/** SwiftPM test targets live under Tests/; Xcode test files end in Tests.swift. */
/** A file under a SwiftPM test target or an Xcode test bundle folder (`Tests/`, `AppTests/`, `AppUITests/`). */
export const isSwiftTestFile = (p: string): boolean => /(^|\/)[A-Za-z]*Tests\//.test(p)

/**
 * The file name says nothing reliable (`LoadTest.swift` is often production code); a test imports a test
 * framework. A shared test-support file outside the test folders counts too, which is what it is.
 */
const TEST_FRAMEWORKS = new Set(['XCTest', 'Testing'])

function visibilityOf(decl: Node): Visibility {
  const mods = firstOfType(decl, 'modifiers')
  const vis = mods ? firstOfType(mods, 'visibility_modifier')?.text : undefined
  return vis && /^(private|fileprivate)/.test(vis) ? 'private' : 'public'
}

/** `class`, `struct`, `enum`, `actor` or `extension`: the keyword token of a class_declaration. */
function declarationKeyword(decl: Node): string {
  for (const c of decl.children) if (c && !c.isNamed && /^(class|struct|enum|actor|extension)$/.test(c.type)) return c.type
  return 'class'
}

const ELEMENT_KIND: Record<string, Element['kind']> = { class: 'class', struct: 'struct', enum: 'enum', actor: 'class', extension: 'type' }

function nameOf(decl: Node): string | null {
  const name = decl.childForFieldName('name')
  if (!name) return null
  if (name.type === 'type_identifier' || name.type === 'simple_identifier') return name.text
  const ids = descendantsOfType(name, 'type_identifier')
  return ids[ids.length - 1]?.text ?? name.text
}

function member(node: Node): Member | null {
  const params = (n: Node) => namedChildren(n).filter((c) => c.type === 'parameter').length
  if (node.type === 'function_declaration') {
    const name = node.childForFieldName('name')?.text
    if (!name || !firstOfType(node, 'function_body')) return null
    return { name, kind: 'method', visibility: visibilityOf(node), start: line(node), end: endLine(node), cc: swiftComplexity(node), arity: params(node) }
  }
  if (node.type === 'init_declaration' || node.type === 'deinit_declaration') {
    const name = node.type === 'init_declaration' ? 'init' : 'deinit'
    return { name, kind: 'method', visibility: visibilityOf(node), start: line(node), end: endLine(node), cc: swiftComplexity(node), arity: params(node) }
  }
  if (node.type === 'property_declaration') {
    const computed = firstOfType(node, 'computed_property')
    const name = node.childForFieldName('name')?.text ?? firstOfType(node, 'pattern')?.text
    if (!computed || !name) return null
    return { name, kind: 'method', visibility: visibilityOf(node), start: line(node), end: endLine(node), cc: swiftComplexity(computed), arity: 0 }
  }
  return null
}

interface Ctx {
  elements: Map<string, Element>
  moduleMembers: Member[]
  refs: NameRef[]
}

function declaration(decl: Node, ctx: Ctx) {
  const name = nameOf(decl)
  if (!name) return
  const keyword = decl.type === 'protocol_declaration' ? 'protocol' : declarationKeyword(decl)
  let el = ctx.elements.get(name)
  if (!el) {
    el = { name, kind: keyword === 'protocol' ? 'protocol' : ELEMENT_KIND[keyword], start: line(decl), end: endLine(decl), exported: visibilityOf(decl) === 'public', members: [] }
    if (keyword === 'protocol') el.abstract = true
    ctx.elements.set(name, el)
  } else {
    el.start = Math.min(el.start, line(decl))
    el.end = Math.max(el.end, endLine(decl))
  }
  namedChildren(decl)
    .filter((c) => c.type === 'inheritance_specifier')
    .forEach((spec, i) => {
      const target = descendantsOfType(spec, 'type_identifier').pop()?.text ?? spec.text
      ctx.refs.push({ from: name, kind: keyword === 'class' && i === 0 ? 'inherits' : 'implements', target, line: line(spec) })
    })
  const body = decl.childForFieldName('body')
  for (const c of body ? namedChildren(body) : []) {
    if (c.type === 'class_declaration' || c.type === 'protocol_declaration') declaration(c, ctx)
    else {
      const m = member(c)
      if (m) el.members.push(m)
    }
  }
}

function collectImports(root: Node): RawImport[] {
  const out: RawImport[] = []
  for (const imp of namedChildren(root).filter((n) => n.type === 'import_declaration')) {
    const id = firstOfType(imp, 'identifier')
    const mod = id ? firstOfType(id, 'simple_identifier')?.text : undefined
    if (mod) out.push({ spec: mod, names: ['*'], kind: 'import', line: line(imp) })
  }
  return out
}

export async function extractSwift(relPath: string, source: string, hash: string): Promise<FileFacts> {
  const parser = await getParser('swift')
  const tree = parser.parse(source)
  if (!tree) throw new Error('parse failed: ' + relPath)
  const root = tree.rootNode
  const ctx: Ctx = { elements: new Map(), moduleMembers: [], refs: [] }
  for (const stmt of namedChildren(root)) {
    if (stmt.type === 'class_declaration' || stmt.type === 'protocol_declaration') declaration(stmt, ctx)
    else if (stmt.type === 'function_declaration') {
      const m = member(stmt)
      if (m) ctx.moduleMembers.push({ ...m, kind: 'function' })
    }
  }
  const imports = collectImports(root)
  const elements = [...ctx.elements.values()]
  if (ctx.moduleMembers.length || !elements.length) {
    const base = (relPath.split('/').pop() ?? relPath).replace(/\.swift$/, '')
    elements.unshift({ name: base, kind: 'module', start: 1, end: endLine(root), exported: true, members: ctx.moduleMembers })
  }
  return {
    path: relPath,
    lang: 'swift',
    hash,
    loc: source.split('\n').length,
    isTest: isSwiftTestFile(relPath) || imports.some((i) => TEST_FRAMEWORKS.has(i.spec)),
    elements,
    imports,
    refs: ctx.refs,
    parseError: root.hasError || undefined,
  }
}
