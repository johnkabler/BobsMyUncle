import { describe, it, expect } from 'vitest'
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { extractRust, isRsTestFile } from '../src/lang/rust.js'
import { RustResolver, crateName } from '../src/lang/resolve.js'

const F = 'test/fixtures/rs-app/'
const ex = (p: string) => extractRust(p, readFileSync(F + p, 'utf8'), 'h')
const cc = async (body: string) => (await extractRust('x.rs', `fn f(a: i32, b: i32) -> i32 {\n${body}\n}\n`, 'h')).elements[0].members[0].cc

describe('rust extractor', () => {
  it('puts impl methods on their type and leaves #[cfg(test)] code out', async () => {
    const order = await ex('src/domain/order.rs')
    const el = order.elements.find((e) => e.name === 'Order')!
    expect(el.kind).toBe('struct')
    expect(el.members.map((m) => [m.name, m.visibility])).toEqual([
      ['total', 'public'],
      ['label', 'private'],
    ])
    expect(order.imports.map((i) => i.spec)).toEqual(['crate::http::ROUTE'])
    expect(order.parseError).toBeUndefined()
  })

  it('reads traits, use lists, aliases, wildcards and self re-exports', async () => {
    const domain = await ex('src/domain/mod.rs')
    expect(domain.elements.find((e) => e.name === 'Repo')).toMatchObject({ kind: 'interface', abstract: true })
    expect(domain.imports.map((i) => i.spec)).toEqual(['self::order::Order'])

    const many = await extractRust('x.rs', 'use crate::a::{b, c::D as E, f::*};\nuse super::g;\n', 'h')
    expect(many.imports.map((i) => [i.spec, i.aliases])).toEqual([
      ['crate::a::b', undefined],
      ['crate::a::c::D', { E: 'D' }],
      ['crate::a::f::*', undefined],
      ['super::g', undefined],
    ])
  })

  it('records trait impls as implements edges', async () => {
    const facts = await extractRust('x.rs', 'pub struct S;\ntrait T { fn t(&self) {} }\nimpl T for S { fn t(&self) {} }\n', 'h')
    expect(facts.refs).toContainEqual(expect.objectContaining({ from: 'S', kind: 'implements', target: 'T' }))
    expect(facts.elements.find((e) => e.name === 'S')!.members[0]).toMatchObject({ name: 't', visibility: 'public' })
  })

  it('counts if, loops, non-wildcard match arms and short-circuit operators', async () => {
    expect(await cc('a')).toBe(1)
    expect(await cc('if a > 1 && b > 1 || a == b { 1 } else if let Some(v) = Some(a) { v } else { 0 }')).toBe(5)
    expect(await cc('let mut s = 0; for i in 0..a { s += i; } while s > b { s -= 1; } loop { break; } s')).toBe(3)
    expect(await cc('match a { 1 | 2 => 1, n if n > 5 => 2, _ => 3 }')).toBe(3)
    // each `?` and `let ... else` is an early return
    expect(await cc('let Some(v) = g(a) else { return 0 };\nlet w = h(b).ok()?;\nv + w')).toBe(3)
  })

  it('treats integration tests and benches as test files', () => {
    expect(isRsTestFile('tests/it.rs')).toBe(true)
    expect(isRsTestFile('crates/core/benches/b.rs')).toBe(true)
    expect(isRsTestFile('src/domain/order.rs')).toBe(false)
  })
})

describe('rust resolver', () => {
  const files = ['Cargo.toml', 'src/lib.rs', 'src/domain/mod.rs', 'src/domain/order.rs', 'src/application/mod.rs', 'src/http.rs']
  const r = new RustResolver(F, files)
  const imp = (spec: string) => ({ spec, names: [spec.split('::').pop()!], kind: 'import' as const, line: 1 })

  it('follows crate, self and super paths to the module file', () => {
    expect(r.resolve('src/http.rs', imp('crate::application::Service'))).toEqual(['src/application/mod.rs'])
    expect(r.resolve('src/domain/mod.rs', imp('self::order::Order'))).toEqual(['src/domain/order.rs'])
    expect(r.resolve('src/domain/order.rs', imp('super::Repo'))).toEqual(['src/domain/mod.rs'])
    expect(r.resolve('src/http.rs', imp('crate::domain::order::Item'))).toEqual(['src/domain/order.rs'])
  })

  it('resolves the crate by name and names other crates as externals', () => {
    expect(r.resolve('src/http.rs', imp('shop_core::domain::Order'))).toEqual(['src/domain/mod.rs'])
    expect(r.resolve('src/http.rs', imp('std::collections::HashMap'))).toEqual(['ext:std'])
    expect(r.resolve('src/http.rs', imp('serde::Serialize'))).toEqual(['ext:serde'])
  })
})

describe('rust crate name', () => {
  it('reads [package] name wherever it sits, and prefers [lib] name', () => {
    const pkg = '[package]\nauthors = ["A <a@b.c>"]\ndescription = "[beta] x"\nname = "my-crate"\n\n[[bin]]\nname = "cli"\n'
    expect(crateName(pkg)).toBe('my_crate')
    expect(crateName('[lib]\nname = "core_lib"\n\n[package]\nname = "my-crate"\n')).toBe('core_lib')
    expect(crateName('[workspace]\nmembers = ["a"]\n')).toBeUndefined()
  })

  it('marks pub use as a re-export and plain use as an import', async () => {
    const facts = await extractRust('x.rs', 'pub use a::B;\npub(crate) use c::D as E;\nuse f::G;\n', 'h')
    expect(facts.imports.map((i) => [i.spec, i.kind])).toEqual([
      ['a::B', 'reexport'],
      ['c::D', 'reexport'],
      ['f::G', 'import'],
    ])
  })
})

describe('rust out-of-line test modules', () => {
  const tests = async (file: string, src: string) => (await extractRust(file, src, 'h')).testModules
  it('lists the files a #[cfg(test)] mod declaration loads', async () => {
    expect(await tests('src/foo.rs', '#[cfg(test)]\nmod tests;\nmod real;\n')).toEqual(['src/foo/tests.rs', 'src/foo/tests/mod.rs'])
    expect(await tests('src/lib.rs', '#[cfg(test)]\nmod tests;\n')).toEqual(['src/tests.rs', 'src/tests/mod.rs'])
    expect(await tests('src/a/mod.rs', '#[cfg(test)]\nmod t;\n')).toEqual(['src/a/t.rs', 'src/a/t/mod.rs'])
    expect(await tests('src/bin/cli.rs', '#[cfg(test)]\nmod t;\n')).toEqual(['src/bin/t.rs', 'src/bin/t/mod.rs'])
    expect(await tests('src/foo.rs', '#[cfg(test)]\n#[path = "foo_tests.rs"]\nmod tests;\n')).toEqual(['src/foo_tests.rs'])
    expect(await tests('src/foo.rs', 'mod inner {\n    #[cfg(test)]\n    mod t;\n}\n')).toEqual(['src/foo/inner/t.rs', 'src/foo/inner/t/mod.rs'])
    // An inline test module has no file of its own; a plain `mod x;` is production code.
    expect(await tests('src/foo.rs', '#[cfg(test)]\nmod tests {\n    #[test]\n    fn t() {}\n}\nmod x;\n')).toEqual([])
  })
})

describe('rust re-export edges', () => {
  it('drops only a re-export of the module\'s own descendant in the same crate', () => {
    const root = mkdtempSync(join(tmpdir(), 'bmu-rs-'))
    writeFileSync(join(root, 'Cargo.toml'), '[package]\nname = "app"\n')
    const r = new RustResolver(root, ['Cargo.toml'].concat(
      ['lib', 'main', 'http', 'domain/mod', 'domain/order', 'domain/order/line'].map((m) => `src/${m}.rs`),
    ))
    rmSync(root, { recursive: true, force: true })
    const re = (spec: string) => ({ spec, names: ['X'], kind: 'reexport' as const, line: 1 })
    expect(r.linksModules('src/lib.rs', re('domain::X'), 'src/domain/mod.rs')).toBe(false)
    expect(r.linksModules('src/domain/mod.rs', re('self::order::line::X'), 'src/domain/order/line.rs')).toBe(false)
    expect(r.linksModules('src/domain/mod.rs', re('crate::http::X'), 'src/http.rs')).toBe(true)
    expect(r.linksModules('src/domain/order.rs', re('super::X'), 'src/domain/mod.rs')).toBe(true)
    expect(r.linksModules('src/main.rs', re('app::domain::X'), 'src/domain/mod.rs')).toBe(true)
    expect(r.linksModules('src/lib.rs', { ...re('domain::X'), kind: 'import' }, 'src/domain/mod.rs')).toBe(true)
  })
})
