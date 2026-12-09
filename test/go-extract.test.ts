import { describe, it, expect } from 'vitest'
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { extractGo, isGoTestFile } from '../src/lang/golang.js'
import { GoResolver } from '../src/lang/resolve.js'
import { parseCoverage, parseGoCover, pathMapper } from '../src/ingest/coverage.js'
import { goModulesAbove, toRepoPath } from '../src/lang/gomod.js'

const F = 'test/fixtures/go-app/'
const ex = (p: string) => extractGo(p, readFileSync(F + p, 'utf8'), 'h')
const fn = (body: string) => extractGo('x.go', `package x\n\nfunc F(a, b int) int {\n${body}\n}\n`, 'h')
const cc = async (body: string) => (await fn(body)).elements[0].members[0].cc

describe('go extractor', () => {
  it('puts methods on their receiver type, functions on the module element', async () => {
    const order = await ex('internal/domain/order.go')
    const el = order.elements.find((e) => e.name === 'Order')!
    expect(el.kind).toBe('struct')
    expect(el.members.map((m) => [m.name, m.visibility])).toEqual([
      ['Total', 'public'],
      ['empty', 'private'],
    ])
    expect(order.elements.find((e) => e.name === 'Item')!.kind).toBe('struct')
    expect(order.refs).toContainEqual(expect.objectContaining({ from: 'Order', kind: 'association', target: 'Item' }))

    const repo = await ex('internal/domain/repo.go')
    expect(repo.elements.find((e) => e.name === 'Repo')!.kind).toBe('interface')

    const bad = await ex('internal/domain/bad.go')
    expect(bad.elements[0]).toMatchObject({ name: 'bad', kind: 'module' })
    expect(bad.elements[0].members.map((m) => m.name)).toEqual(['Leak'])
  })

  it('reads plain, aliased and grouped imports', async () => {
    const svc = await ex('internal/application/service.go')
    expect(svc.imports.map((i) => i.spec)).toEqual(['fmt', 'example.com/shop/internal/domain'])
    expect(svc.imports[1].aliases).toEqual({ d: 'domain' })
  })

  it('counts if, for, non-default cases and short-circuit operators', async () => {
    expect(await cc('return a')).toBe(1)
    expect(await cc('if a > 1 && b > 1 || a == b { return 1 }\nreturn 0')).toBe(4)
    expect(await cc('for i := 0; i < a; i++ { b++ }\nreturn b')).toBe(2)
    expect(await cc('switch a { case 1, 2: return 1; case 3: return 2; default: return 3 }')).toBe(3)
    expect(await cc('switch any(a).(type) { case int: return 1 }\nreturn 0')).toBe(2)
    expect(await cc('select { case <-make(chan int): return 1; default: return 0 }')).toBe(2)
    // a closure's branches belong to the enclosing function
    expect(await cc('f := func() int { if a > 0 { return 1 }; return 0 }\nreturn f()')).toBe(2)
  })

  it('recognises _test.go files', () => {
    expect(isGoTestFile('internal/domain/order_test.go')).toBe(true)
    expect(isGoTestFile('internal/domain/order.go')).toBe(false)
  })
})

describe('go resolver', () => {
  const files = [
    'go.mod',
    'internal/domain/order.go',
    'internal/domain/repo.go',
    'internal/domain/order_test.go',
    'internal/http/handler.go',
  ]
  const r = new GoResolver(F, files)
  const imp = (spec: string) => ({ spec, names: ['*'], kind: 'import' as const, line: 1 })

  it('maps an import path in the module to every non-test file of that package', () => {
    expect(r.resolve('internal/http/handler.go', imp('example.com/shop/internal/domain')).sort()).toEqual([
      'internal/domain/order.go',
      'internal/domain/repo.go',
    ])
  })

  it('names standard library and third-party packages as externals', () => {
    expect(r.resolve('internal/http/handler.go', imp('net/http'))).toEqual(['ext:net'])
    expect(r.resolve('internal/http/handler.go', imp('github.com/acme/kit/log'))).toEqual(['ext:github.com/acme/kit'])
  })
})

describe('go coverage profile', () => {
  it('spreads each block count over its lines and keeps the highest', () => {
    const report = parseGoCover('mode: set\nexample.com/x/a.go:3.10,5.2 2 1\nexample.com/x/a.go:5.2,6.4 1 0\n')
    expect([...report.get('example.com/x/a.go')!]).toEqual([
      [3, 1],
      [4, 1],
      [5, 1],
      [6, 0],
    ])
    expect(parseCoverage('mode: atomic\n').size).toBe(0)
  })
})

describe('go modules in a subfolder', () => {
  const repo = (files: Record<string, string>) => {
    const root = mkdtempSync(join(tmpdir(), 'bmu-go-'))
    for (const [rel, text] of Object.entries(files)) {
      mkdirSync(join(root, rel, '..'), { recursive: true })
      writeFileSync(join(root, rel), text)
    }
    return root
  }

  it('finds go.mod above the source files and rewrites import paths to repo paths', () => {
    const root = repo({ 'server/go.mod': 'module github.com/acme/museum\n', 'cli/go.mod': 'module github.com/acme/museum/cli\n' })
    const mods = goModulesAbove(root, ['server/pkg/a/a.go', 'cli/main.go'])
    expect(mods.map((m) => [m.path, m.dir])).toEqual([
      ['github.com/acme/museum/cli', 'cli'],
      ['github.com/acme/museum', 'server'],
    ])
    expect(toRepoPath(mods, 'github.com/acme/museum/pkg/a/a.go')).toBe('server/pkg/a/a.go')
    expect(toRepoPath(mods, 'github.com/acme/museum/cli/main.go')).toBe('cli/main.go')
    expect(toRepoPath(mods, 'github.com/other/x.go')).toBeNull()
    rmSync(root, { recursive: true, force: true })
  })

  it('maps coverprofile paths through the module, and resolves imports the same way', () => {
    const root = repo({ 'server/go.mod': 'module github.com/acme/museum\n' })
    const map = pathMapper(root, ['server/pkg/store/store.go', 'other/pkg/store/store.go'])
    expect(map('github.com/acme/museum/pkg/store/store.go')).toBe('server/pkg/store/store.go')
    const r = new GoResolver(root, ['server/go.mod', 'server/pkg/store/store.go', 'server/pkg/billing/billing.go'])
    const store = { spec: 'github.com/acme/museum/pkg/store', names: ['*'], kind: 'import' as const, line: 1 }
    expect(r.resolve('server/pkg/billing/billing.go', store)).toEqual(['server/pkg/store/store.go'])
    expect(r.isLocal('x.go', store)).toBe(true)
    expect(r.isLocal('x.go', { ...store, spec: 'net/http' })).toBe(false)
    rmSync(root, { recursive: true, force: true })
  })
})
