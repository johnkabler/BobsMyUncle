import type { Element, FileFacts, Member, NameRef, RawImport, Visibility } from '../core/model.js'
import { getParser, line, endLine, walk, namedChildren, firstOfType, descendantsOfType, type Node } from './treesitter.js'

const DECISIONS = new Set(['if_statement', 'for_statement', 'expression_case', 'type_case', 'communication_case'])

/** McCabe: 1 + branches (`if`, `for`, each non-default `case`) + short-circuit `&&` / `||`. */
export function goComplexity(node: Node): number {
  let cc = 1
  walk(node, (n) => {
    if (DECISIONS.has(n.type)) cc++
    else if (n.type === 'binary_expression') {
      const op = n.childForFieldName('operator')?.type
      if (op === '&&' || op === '||') cc++
    }
  })
  return cc
}

export const isGoTestFile = (p: string): boolean => p.endsWith('_test.go')

/** Exported identifiers start with an upper-case letter. */
const visibilityOf = (name: string): Visibility => (/^\p{Lu}/u.test(name) ? 'public' : 'private')

/** Receiver type name of a method: `(s *Svc)`, `(Svc)`, `(l List[T])` all give the type name. */
function receiverType(method: Node): string | null {
  const recv = method.childForFieldName('receiver')
  const ids = recv ? descendantsOfType(recv, 'type_identifier') : []
  return ids[0]?.text ?? null
}

function collectImports(root: Node): RawImport[] {
  const out: RawImport[] = []
  for (const spec of descendantsOfType(root, 'import_spec')) {
    const path = spec.childForFieldName('path')
    const content = path ? firstOfType(path, 'interpreted_string_literal_content') : null
    if (!content) continue
    const alias = spec.childForFieldName('name')?.text
    const short = content.text.split('/').pop() ?? content.text
    out.push({
      spec: content.text,
      names: ['*'],
      aliases: alias && alias !== '_' && alias !== '.' ? { [alias]: short } : undefined,
      kind: 'import',
      line: line(spec),
    })
  }
  return out
}

/** Named types referenced from a type's fields or an interface's methods, for association edges. */
function typeRefs(from: string, body: Node): NameRef[] {
  const out: NameRef[] = []
  for (const t of descendantsOfType(body, ['type_identifier', 'qualified_type'])) {
    if (t.type === 'type_identifier' && t.parent?.type === 'qualified_type') continue
    out.push({ from, kind: 'association', target: t.text, line: line(t) })
  }
  return out
}

function func(node: Node, kind: Member['kind']): Member | null {
  const name = node.childForFieldName('name')?.text
  if (!name) return null
  const params = node.childForFieldName('parameters')
  return {
    name,
    kind,
    visibility: visibilityOf(name),
    start: line(node),
    end: endLine(node),
    cc: goComplexity(node),
    arity: params ? params.namedChildren.filter((c) => c?.type.endsWith('parameter_declaration')).length : 0,
  }
}

export async function extractGo(relPath: string, source: string, hash: string): Promise<FileFacts> {
  const parser = await getParser('go')
  const tree = parser.parse(source)
  if (!tree) throw new Error('parse failed: ' + relPath)
  const root = tree.rootNode
  const elements = new Map<string, Element>()
  const refs: NameRef[] = []
  const moduleMembers: Member[] = []

  const typeElement = (name: string, kind: Element['kind'], node: Node | null): Element => {
    let el = elements.get(name)
    if (!el) {
      el = { name, kind, start: node ? line(node) : 1, end: node ? endLine(node) : 1, exported: visibilityOf(name) === 'public', members: [] }
      elements.set(name, el)
    } else if (node) {
      Object.assign(el, { kind, start: line(node), end: endLine(node) })
    }
    return el
  }

  for (const decl of namedChildren(root)) {
    if (decl.type === 'type_declaration') {
      for (const spec of namedChildren(decl)) {
        const name = spec.childForFieldName('name')?.text
        const type = spec.childForFieldName('type')
        if (!name || !type) continue
        const kind = type.type === 'struct_type' ? 'struct' : type.type === 'interface_type' ? 'interface' : 'type'
        typeElement(name, kind, spec)
        if (kind !== 'type') refs.push(...typeRefs(name, type).filter((r) => r.target !== name))
      }
    } else if (decl.type === 'method_declaration') {
      const owner = receiverType(decl)
      const m = func(decl, 'method')
      if (owner && m) typeElement(owner, 'struct', null).members.push(m)
    } else if (decl.type === 'function_declaration') {
      const m = func(decl, 'function')
      if (m) moduleMembers.push(m)
    }
  }

  const base = (relPath.split('/').pop() ?? relPath).replace(/\.go$/, '')
  const all = [...elements.values()]
  // Methods may live in a different file than their type: keep the span of what this file holds.
  for (const el of all) {
    if (el.members.length && el.start === 1 && el.end === 1) {
      el.start = Math.min(...el.members.map((m) => m.start))
      el.end = Math.max(...el.members.map((m) => m.end))
    }
  }
  if (moduleMembers.length || !all.length) {
    all.unshift({ name: base, kind: 'module', start: 1, end: endLine(root), exported: true, members: moduleMembers })
  }

  return {
    path: relPath,
    lang: 'go',
    hash,
    loc: source.split('\n').length,
    isTest: isGoTestFile(relPath),
    elements: all,
    imports: collectImports(root),
    refs,
    parseError: root.hasError || undefined,
  }
}
