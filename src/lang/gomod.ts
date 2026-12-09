import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'

/** A Go module: its import path (go.mod `module` line) and the repo directory holding go.mod ('' = root). */
export interface GoModule {
  path: string
  dir: string
}

function readModule(root: string, dir: string): GoModule | null {
  try {
    const m = readFileSync(path.join(root, dir, 'go.mod'), 'utf8').match(/^module\s+(\S+)/m)
    return m ? { path: m[1], dir } : null
  } catch {
    return null
  }
}

const longestFirst = (mods: GoModule[]) => mods.sort((a, b) => b.path.length - a.path.length)
const dirOf = (f: string) => (path.posix.dirname(f) === '.' ? '' : path.posix.dirname(f))

/** Modules from the go.mod files in a file list. */
export function goModules(root: string, files: Iterable<string>): GoModule[] {
  const out: GoModule[] = []
  for (const f of files) {
    if (f !== 'go.mod' && !f.endsWith('/go.mod')) continue
    const mod = readModule(root, dirOf(f))
    if (mod) out.push(mod)
  }
  return longestFirst(out)
}

/** Modules found by walking up from each .go file, for callers that only know the source files. */
export function goModulesAbove(root: string, files: Iterable<string>): GoModule[] {
  const seen = new Set<string>()
  const out: GoModule[] = []
  for (const f of files) {
    if (!f.endsWith('.go')) continue
    for (let dir = dirOf(f); !seen.has(dir); dir = dir ? dirOf(dir) : dir) {
      seen.add(dir)
      if (existsSync(path.join(root, dir, 'go.mod'))) {
        const mod = readModule(root, dir)
        if (mod) out.push(mod)
      }
      if (!dir) break
    }
  }
  return longestFirst(out)
}

/** `example.com/shop/internal/x.go` -> `server/internal/x.go` when go.mod for example.com/shop is in server/. */
export function toRepoPath(mods: GoModule[], importPath: string): string | null {
  const mod = mods.find((m) => importPath === m.path || importPath.startsWith(m.path + '/'))
  if (!mod) return null
  return path.posix.join(mod.dir, importPath.slice(mod.path.length + 1)).replace(/^\.$/, '')
}
