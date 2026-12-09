import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { extractGo, isGoTestFile } from '../src/lang/golang.js'
import { GoResolver } from '../src/lang/resolve.js'
import { parseCoverage, parseGoCover } from '../src/ingest/coverage.js'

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
