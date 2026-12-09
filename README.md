# BobsMyUncle (`bmu`)

A live UML + code-quality monitor **built for LLM coding agents** (Claude Code, OpenCode, Grok Build) and the humans watching them.
Inspired by Uncle Bob's [uml-viewer](https://github.com/unclebob/uml-viewer), rebuilt for **TypeScript, Python and Elixir**, with Go, Rust and Swift on top.

`bmu` keeps a UML-style model of your repo up to date as files change: modules, classes, React components/hooks,
DI services, ORM entities, Elixir behaviours/schemas/LiveViews, Go/Rust/Swift types with their methods, and the dependencies between them. It computes

- **cyclomatic complexity** per function/method (React handlers and effects measured separately),
- **test coverage** per member (LCOV / Cobertura from vitest, jest, pytest/coverage.py, ExUnit/ExCoveralls; Go coverprofiles),
- **CRAP** (`cc² × (1 − cov)³ + cc`), **newly uncovered lines**,
- **mutation testing** results (Stryker's mutation-testing-report-schema, or a generic JSON list),
- **import cycles**, **dependency-rule (layer) violations**, and Robert C. Martin's package metrics (I, A, D),

and tells the agent — in-band, right after an edit — **only what got worse** because of its change.
It never blocks the agent. Pre-existing debt is baselined and not nagged about.

```
bmu: 1 code-quality regression from your recent changes (report only, not blocking):
  bmu-8681e [new] dependency-rule violation: src/core/domains/users/user.entity.ts:3 → src/http/orders.controller.ts (src/core/domains (inner) must not depend on src/http (outer))
  Fix if in scope, or `bmu ack <id> "<reason>"` if intentional. Details: `bmu explain <id>`.
```

🎬 **Explainer video:** [video/bmu-explainer.mp4](video/bmu-explainer.mp4) (4:45) — Uncle Bob, clean code, the metrics, and how agents use bmu.

## Install

Requires Node ≥ 22.5 (uses the built-in `node:sqlite`). No native build steps: parsing uses tree-sitter WASM.

```sh
git clone https://github.com/johnkabler/BobsMyUncle && cd BobsMyUncle
pnpm install && pnpm build && npm link     # puts `bmu` on your PATH
```

## Hook it into your agent

Run inside the repo you want to watch. Installs are **local by default**: files are added to `.git/info/exclude`,
so teammates are unaffected and nothing is committed.

```sh
bmu install claude       # .claude/settings.local.json hooks + .claude/rules/bmu.md + `claude mcp add -s local bmu`
bmu install claude --statusline   # also show `bmu statusline` in Claude Code's status bar for this project
bmu install opencode     # .opencode/plugins/bmu/index.js (OpenCode V2 plugin)
bmu install grok         # .grok/hooks/bmu.json + .grok/rules/bmu.md, then run /hooks-trust once in grok
bmu install grok --shared   # same, but writes an AGENTS.md section and doesn't hide the files from git
```

Claude Code users can also install bmu as a **plugin** instead (hooks + MCP server + skill; needs `bmu` on PATH):

```
/plugin install bmu --marketplace johnkabler/BobsMyUncle
```

(Use either the plugin or `bmu install claude`, not both, or each hook runs twice.)

What each harness gets:

| | Claude Code | OpenCode V2 | Grok Build |
|---|---|---|---|
| After every edit/bash | `PostToolUse` → `additionalContext` | regression note appended to the tool result (`tool.hook("execute.after")`) | `PostToolUse` → `additionalContext` |
| Session start | baseline reset + **bmu prime brief injected as context** (resume/compact keep the baseline) | baseline reset | baseline reset |
| Between turns | `UserPromptSubmit` delivers anything new (e.g. background coverage results) | live status block in every model call (`session.hook("context")`) | — |
| Tools | MCP `bmu_*` tools (local scope) + `.claude/rules/bmu.md` / plugin skill | native `bmu.prime/status/findings/explain/diagram/ack/diff/coverage_run` | MCP server `bmu mcp` in `.grok/config.toml` + `.grok/rules/bmu.md` |
| Turn end | `Stop` hook only snapshots (never keeps Claude working) | — | `Stop` hook only snapshots |
| Status bar | `--statusline` | — | `bmu statusline` for `[ui.status_line] type="command"` |
| Live events | — | — | `bmu watch` works as a Grok `monitor` stream |

Grok also loads `.claude/settings*.json` hooks; when both are installed, the Claude copy stays silent inside Grok.

Both were verified end-to-end with real sessions: the agent reads `bmu prime`, sees the note after a bad edit,
and either fixes the problem or acknowledges it with `bmu ack`.

## CLI

```
bmu prime                  architecture brief + current findings (for agents at task start)
bmu status                 one-line health summary
bmu scan                   analyse (incremental, cached by content hash)
bmu findings [--new]       open findings; --new = regressions since baseline
bmu explain <id|file|dir|Element>
bmu diagram [path] [--view auto|classes|components]   Mermaid UML (class or component view)
bmu ack <id> <reason>      acknowledge (not reported again unless it gets worse)
bmu baseline               accept current findings as the baseline
bmu coverage run [--all] [files...]   run affected tests with coverage and ingest
bmu check [--new]          CI gate: exit 1 on (new) high/medium findings
bmu watch                  print regressions as files change
bmu serve [--port N]       live browser viewer (drill-down diagrams, findings, SSE updates)
bmu remember <note>        durable architecture note shown in prime
bmu diff [ref]             structural regressions vs a git ref (default: merge-base with main)
bmu init [--shared]        write config with inferred layers/runners (.bmu/config.yaml)
bmu doctor                 diagnose parsing/resolution/coverage setup
bmu mcp                    MCP server over stdio (any MCP-capable harness)
bmu propose add <name> "Core=src/a,src/b" "Web=src/web"   what-if grouping (inner first), evaluated without code changes
bmu mutate [files]         Stryker on changed TS/JS files; surviving mutants become findings
bmu hotspots               git churn × complexity
```

## Coverage

- **Passive:** whenever `coverage/lcov.info`, `cover/lcov.info`, `coverage.xml`, … change, bmu ingests them.
  Absolute CI/Docker paths (`/app/lib/x.ex`, `/home/ci/...`) are mapped back to repo files automatically.
- **Background (default on):** after an edit, bmu picks the tests most likely to exercise the changed files
  (name-matched tests, direct importers, then transitive dependents; max 25) and runs them with coverage,
  writing reports to `.bmu/cov/` so your own `coverage/` is never touched. Results arrive with the next hook.
  - vitest: `vitest run <tests> --coverage.include=<changed>` · jest: `--coverageDirectory .bmu/cov/... --coverageThreshold={}`
  - pytest via `uv run`: pytest-cov if present, else `coverage run`, else an ephemeral `uv run --with pytest-cov`.
    `integration`-marked tests are skipped in background runs.
  - ExUnit: `mix coveralls.lcov` when ExCoveralls is present, otherwise `mix test --cover --export-coverage` and a
    small `:cover` → LCOV export (no project changes).
- Go, Rust and Swift have no background runner yet, so their coverage is passive only. Write a report where bmu
  looks (or list it under `coverage.reports`):
  - Go: `go test -coverprofile=coverage.out ./...` (read as-is, no conversion; its import paths map to files
    through `go.mod`, wherever that sits)
  - Rust: `cargo llvm-cov --lcov --output-path lcov.info`
  - Swift: `swift test --enable-code-coverage`, then
    `llvm-cov export -format=lcov .build/debug/<Pkg>PackageTests.xctest/Contents/MacOS/<Pkg>PackageTests -instr-profile .build/debug/codecov/default.profdata > coverage/lcov.info`
- Coverage measured against an older version of a file is marked **stale** instead of producing bogus findings.

### Go, Rust and Swift: what a dependency is

The import graph is only as fine as the language's import unit:

- **Go** imports packages, so `import "example.com/shop/internal/domain"` is an edge to every non-test file in that
  directory. Module paths come from each `go.mod`, which can sit in any folder (`server/go.mod` for
  `github.com/acme/museum`). Methods attach to their receiver type, even across files. `_test.go` files are tests.
- **Rust** edges follow `use` paths through the module tree, which bmu derives from the file layout under each crate's
  `src/` (`lib.rs`, `a.rs`, `a/mod.rs`, `a/b.rs`). `mod x;` declarations are not edges, so a parent module and its
  children don't form a false cycle. For the same reason a `pub use` of the module's own descendant is no edge
  either: a path that ends at a re-export (`use crate::Error` with `pub use error::Error` in `lib.rs`) follows it to
  the file that defines the item. Any other re-export (sideways, outward, another crate) is a dependency, so an inner
  layer that re-exports an outer-layer item is a dependency-rule violation.
  A child that uses an item its parent defines, while the parent uses one of the child's, is a real cycle and is
  reported. Workspace crates resolve by their `Cargo.toml` name (`[lib] name` first, then `[package] name`).
  `#[cfg(test)]` and `#[test]` items are left out; an out-of-line `#[cfg(test)] mod tests;` makes `tests.rs` (or
  `tests/mod.rs`, or its `#[path]`) and everything below it test code. `tests/` and `benches/` are tests.
- **Swift** imports modules, never files, so `import Domain` is an edge to every file of the `Domain` target.
  Targets come from `Package.swift` (`Sources/<Name>`, `Tests/<Name>`, or `path:`). Files inside one module see
  each other without imports, so cycles and layer violations show up between modules only. Xcode projects without a
  `Package.swift` get no local edges. A C or Objective-C target is an external; a target whose folder is empty shows
  up as unresolved in `bmu doctor`. Test code is a file under a `Tests/` or `*Tests/` folder, or one that imports
  `XCTest` or `Testing`; the file name alone decides nothing (`LoadTest.swift` can be production code).

Complexity counts `?` and `let ... else` in Rust and each extra clause of a Swift condition list
(`if let a = x, a > 1`), the same as lizard. Swift parsing uses tree-sitter-swift 0.7.3, which still trips on some
Swift 6 syntax (`nonisolated(unsafe)`, `isolated deinit`, value generics); those files are listed as parse errors in
`bmu doctor`, and tree-sitter recovers around the bad node, so the rest of the file is still measured.

## Configuration (optional)

`bmu.config.yaml` (or local-only `.bmu/config.yaml`) in the repo root:

```yaml
exclude: ["example/**"]
rules:
  layers:                 # inner (most stable) first; inner must not depend on outer
    - [src/core/domains]
    - [src/core/application]
    - [src/core/infra, src/http]
  forbidden:
    - { from: src/billing, to: src/pos, reason: "billing is independent of POS" }
thresholds: { crap: 30, cc: 15, uncovered: true }
coverage:
  background: true
  debounce_seconds: 20
runners:
  elixir: { wrap: "docker compose exec app {cmd}" }   # e.g. SeatScouts/b2b runs tests in Docker
  python: { exclude_markers: [integration, slow] }
report: { hook_max_lines: 3, context_max_tokens: 400 }
```

## How findings work

Every finding has a stable id (`bmu-` + hash of rule and subject), so the same problem keeps the same id across runs,
branches and worktrees. State lives in `.bmu/bmu.db` (SQLite, local, gitignored) plus an append-only `.bmu/events.jsonl`.

- The first scan (and every session start) sets the **baseline**: existing findings are not reported.
- A finding is reported once when it is **new**, again only if it gets **worse**, and once when it's **resolved**.
- Code-level findings (CRAP, complexity, uncovered lines) are only reported for files changed since the baseline.
- `bmu ack <id> "<reason>"` silences a finding unless it gets worse.

Nothing is ever pushed to GitHub; there are no tokens and no CI changes.

## Development

```sh
pnpm test          # vitest: extractors + end-to-end pipeline on TS/Python/Elixir/Go/Rust/Swift fixtures
pnpm build         # tsc → dist/
bmu scan           # bmu analyses itself (see bmu.config.yaml)
```

Layout: `src/core` (pure IR, graph metrics, findings) ← `src/lang` (tree-sitter extractors, resolvers), `src/ingest`,
`src/store` ← `src/engine`, `src/runners`, `src/report` ← `src/cli`, `src/server`. See [docs/PLAN.md](docs/PLAN.md).
