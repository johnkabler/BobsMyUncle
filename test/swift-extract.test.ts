import { describe, it, expect } from 'vitest'
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { extractSwift, isSwiftTestFile } from '../src/lang/swift.js'
import { SwiftResolver, argumentsOf } from '../src/lang/resolve.js'

const F = 'test/fixtures/swift-app/'
const ex = (p: string) => extractSwift(p, readFileSync(F + p, 'utf8'), 'h')
const cc = async (body: string) =>
  (await extractSwift('x.swift', `func f(_ a: Int, _ b: Int) -> Int {\n${body}\n}\n`, 'h')).elements[0].members[0].cc

describe('swift extractor', () => {
  it('reads types, protocols, and merges extensions into their type', async () => {
    const order = await ex('Sources/Domain/Order.swift')
    expect(order.elements.find((e) => e.name === 'Repo')).toMatchObject({ kind: 'protocol', abstract: true })
    const el = order.elements.find((e) => e.name === 'Order')!
    expect(el.kind).toBe('struct')
    expect(el.members.map((m) => [m.name, m.visibility])).toEqual([
      ['total', 'public'],
      ['label', 'private'],
    ])
    expect(order.imports.map((i) => i.spec)).toEqual(['Foundation', 'HTTP'])
  })

  it('takes init, computed properties and top-level functions', async () => {
    const svc = await ex('Sources/Application/Service.swift')
    const el = svc.elements.find((e) => e.name === 'Service')!
    expect(el.kind).toBe('class')
    expect(el.members.map((m) => m.name)).toEqual(['init', 'place'])
    const facts = await extractSwift('x.swift', 'struct S { var v: Int { if a { return 1 }; return 0 } }\nfunc top() {}\n', 'h')
    expect(facts.elements.find((e) => e.name === 'S')!.members[0]).toMatchObject({ name: 'v', cc: 2 })
    expect(facts.elements[0]).toMatchObject({ kind: 'module', members: [expect.objectContaining({ name: 'top', kind: 'function' })] })
  })

  it('records the superclass as inherits and conformances as implements', async () => {
    const facts = await extractSwift('x.swift', 'class A: Base, Codable {}\nstruct B: Equatable {}\n', 'h')
    expect(facts.refs).toContainEqual(expect.objectContaining({ from: 'A', kind: 'inherits', target: 'Base' }))
    expect(facts.refs).toContainEqual(expect.objectContaining({ from: 'A', kind: 'implements', target: 'Codable' }))
    expect(facts.refs).toContainEqual(expect.objectContaining({ from: 'B', kind: 'implements', target: 'Equatable' }))
  })

  it('counts branches, loops, catch, ternaries, non-default cases and && / ||', async () => {
    expect(await cc('return a')).toBe(1)
    expect(await cc('guard a > 0 else { return 0 }\nif a > 1 && b > 1 || a == b { return 1 }\nreturn 2')).toBe(5)
    expect(await cc('var s = 0\nfor i in 0..<a { s += i }\nwhile s > b { s -= 1 }\nrepeat { s += 1 } while s < 3\nreturn s')).toBe(4)
    expect(await cc('switch a { case 1, 2: return 1; case let x where x > 5: return x; default: return 0 }')).toBe(3)
    expect(await cc('do { try g() } catch { return 0 }\nreturn a > b ? a : b')).toBe(3)
    // every clause after the first in a condition list is one more condition
    expect(await cc('if let x = g(a), x > 1, case .some = h(b) { return x }\nguard let y = g(b), y > 0 else { return 0 }\nreturn y')).toBe(6)
  })

  it('treats test folders and test-framework imports as tests, never the file name alone', async () => {
    expect(isSwiftTestFile('Tests/DomainTests/OrderTests.swift')).toBe(true)
    expect(isSwiftTestFile('App/AppUITests/LaunchTests.swift')).toBe(true)
    expect(isSwiftTestFile('Sources/Domain/Order.swift')).toBe(false)
    expect(isSwiftTestFile('Sources/Load/LoadTest.swift')).toBe(false)
    const isTest = async (file: string, src: string) => (await extractSwift(file, src, 'h')).isTest
    expect(await isTest('Sources/Load/LoadTest.swift', 'struct LoadTest {}\n')).toBe(false)
    expect(await isTest('Sources/Kit/Waits.swift', 'import XCTest\nfunc wait() {}\n')).toBe(true)
    expect(await isTest('App/OrderSpec.swift', 'import Testing\n@Test func t() {}\n')).toBe(true)
  })
})

describe('swift resolver', () => {
  const files = [
    'Package.swift',
    'Sources/Domain/Order.swift',
    'Sources/Application/Service.swift',
    'Web/Handler.swift',
    'Tests/DomainTests/OrderTests.swift',
  ]
  const r = new SwiftResolver(F, files)
  const imp = (spec: string) => ({ spec, names: ['*'], kind: 'import' as const, line: 1 })

  it('maps a SwiftPM target, custom path included, to its files', () => {
    expect(r.resolve('Web/Handler.swift', imp('Application'))).toEqual(['Sources/Application/Service.swift'])
    expect(r.resolve('Sources/Domain/Order.swift', imp('HTTP'))).toEqual(['Web/Handler.swift'])
    expect(r.resolve('Tests/DomainTests/OrderTests.swift', imp('Domain'))).toEqual(['Sources/Domain/Order.swift'])
  })

  it('names system and third-party modules as externals', () => {
    expect(r.resolve('Web/Handler.swift', imp('Foundation'))).toEqual(['ext:Foundation'])
  })
})

describe('swift Package.swift targets', () => {
  const resolverFor = (manifest: string, files: string[]) => {
    const root = mkdtempSync(join(tmpdir(), 'bmu-swift-'))
    writeFileSync(join(root, 'Package.swift'), manifest)
    const r = new SwiftResolver(root, ['Package.swift', ...files])
    rmSync(root, { recursive: true, force: true })
    return r
  }
  const imp = (spec: string) => ({ spec, names: ['*'], kind: 'import' as const, line: 1 })

  it('finds path: after a .product(...) dependency', () => {
    const r = resolverFor(
      `let package = Package(name: "P", targets: [
  .target(name: "Core", dependencies: [.product(name: "Logging", package: "swift-log")], path: "Src/Core"),
  .executableTarget(name: "App", dependencies: ["Core"]),
])`,
      ['Src/Core/Thing.swift', 'Sources/App/main.swift'],
    )
    expect(r.resolve('Sources/App/main.swift', imp('Core'))).toEqual(['Src/Core/Thing.swift'])
  })

  it('does not take a .target(name:) dependency for a second declaration', () => {
    const r = resolverFor(
      `let package = Package(name: "P", targets: [
  .target(name: "Core", path: "Src/Core"),
  .executableTarget(name: "App", dependencies: [.target(name: "Core")]),
])`,
      ['Src/Core/Thing.swift', 'Sources/App/main.swift'],
    )
    expect(r.resolve('Sources/App/main.swift', imp('Core'))).toEqual(['Src/Core/Thing.swift'])
  })

  it('treats a C target as external and a target with nothing in its folder as a local miss', () => {
    const root = mkdtempSync(join(tmpdir(), 'bmu-swift-'))
    writeFileSync(
      join(root, 'Package.swift'),
      'let package = Package(name: "P", targets: [.target(name: "CTap"), .target(name: "Gone"), .target(name: "App")])',
    )
    mkdirSync(join(root, 'Sources', 'CTap', 'include'), { recursive: true })
    writeFileSync(join(root, 'Sources', 'CTap', 'tap.c'), 'int tap(void) { return 0; }\n')
    const r = new SwiftResolver(root, ['Package.swift', 'Sources/CTap/tap.c', 'Sources/App/main.swift'])
    rmSync(root, { recursive: true, force: true })
    expect(r.resolve('Sources/App/main.swift', imp('CTap'))).toEqual(['ext:CTap'])
    expect(r.isLocal('Sources/App/main.swift', imp('CTap'))).toBe(false)
    expect(r.resolve('Sources/App/main.swift', imp('Gone'))).toEqual([])
    expect(r.isLocal('Sources/App/main.swift', imp('Gone'))).toBe(true)
  })

  it('skips parentheses inside string literals', () => {
    const text = '.target(name: "A", exclude: ["(old)"], path: "x(1)")!'
    expect(argumentsOf(text, '.target('.length)).toBe('name: "A", exclude: ["(old)"], path: "x(1)")')
  })
})

describe('swift isLocal', () => {
  it('knows which modules are this package\'s targets', () => {
    const r = new SwiftResolver(F, ['Package.swift', 'Sources/Domain/Order.swift'])
    const imp = (spec: string) => ({ spec, names: ['*'], kind: 'import' as const, line: 1 })
    expect(r.isLocal('x.swift', imp('Domain'))).toBe(true)
    expect(r.isLocal('x.swift', imp('Foundation'))).toBe(false)
  })
})
