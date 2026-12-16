// What git says about a workspace: its repository name, HEAD, and the commits and files of a span.
import { execFile } from 'node:child_process'
import { readdir, stat } from 'node:fs/promises'
import { COMMITS_MAX, FILES_MAX, type Commit } from './model'

const TIMEOUT_MS = 5000

/** `owner/name` from a remote URL (https, ssh or scp-like); null for anything else. */
export function repoName(url: string): string | null {
  const match = /^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?[^/:]+[:/](.+?)(?:\.git)?\/?$/i.exec(url.trim())
  if (!match) return null
  const parts = match[1]!.split('/').filter(Boolean)
  return parts.length >= 2 ? parts.slice(-2).join('/') : null
}

const SEP = '\u001f'

/** `git log --format=%h<US>%s` lines as commits, newest first. */
export const parseLog = (out: string): Commit[] =>
  out
    .split('\n')
    .filter(Boolean)
    .flatMap((line) => {
      const [sha, ...subject] = line.split(SEP)
      return sha ? [{ sha, subject: subject.join(SEP) }] : []
    })

/** `git status --porcelain` paths, renames as their new path. */
export const parseStatus = (out: string): string[] =>
  out
    .split('\n')
    .filter((line) => line.length > 3)
    .map((line) => {
      const path = line.slice(3)
      const arrow = path.indexOf(' -> ')
      return (arrow >= 0 ? path.slice(arrow + 4) : path).replace(/^"|"$/g, '')
    })

function git(cwd: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('git', ['-C', cwd, ...args], { timeout: TIMEOUT_MS, maxBuffer: 1024 * 1024 }, (error, stdout) => resolve(error ? null : stdout))
  })
}

export async function headOf(cwd: string): Promise<string | null> {
  return (await git(cwd, ['rev-parse', 'HEAD']))?.trim() || null
}

export async function remoteOf(cwd: string): Promise<string | null> {
  const url = (await git(cwd, ['remote', 'get-url', 'origin']))?.trim()
  return url ? repoName(url) : null
}

/** Baseline dirty files are not evidence of new work. */
export async function dirtyFiles(cwd: string): Promise<string[]> {
  const status = await git(cwd, ['status', '--porcelain', '--untracked-files=normal'])
  return parseStatus(status ?? '').slice(0, FILES_MAX)
}

export async function workSince(cwd: string, head: string | null, dirty?: readonly string[]): Promise<{ commits: Commit[]; files: string[] }> {
  const [log, diff, status] = await Promise.all([
    head ? git(cwd, ['log', `--format=%h${SEP}%s`, `-n${COMMITS_MAX}`, `${head}..HEAD`]) : Promise.resolve(null),
    head ? git(cwd, ['diff', '--name-only', head, 'HEAD']) : Promise.resolve(null),
    dirty && dirty.length < FILES_MAX ? dirtyFiles(cwd) : []
  ])
  const before = new Set(dirty)
  const files = [...new Set([...(diff ?? '').split('\n').filter(Boolean), ...status.filter((file) => !before.has(file))])].slice(0, FILES_MAX)
  return { commits: parseLog(log ?? ''), files }
}

/** The root of the repository holding `cwd`, or null outside one. */
export async function topOf(cwd: string): Promise<string | null> {
  return (await git(cwd, ['rev-parse', '--show-toplevel']))?.trim() || null
}

/** The checked-out branch, or null when detached or outside a repository. */
export async function branchOf(cwd: string): Promise<string | null> {
  const branch = (await git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']))?.trim()
  return branch && branch !== 'HEAD' ? branch : null
}

const REPOS_MAX = 100

/** Repositories directly inside a folder (a folder workspace holding several projects). */
export async function reposIn(folder: string): Promise<string[]> {
  const names = await readdir(folder).catch(() => [] as string[])
  const root = folder.replace(/[\\/]+$/, '')
  const found = await Promise.all(
    names
      .filter((name) => !name.startsWith('.'))
      .slice(0, REPOS_MAX * 4)
      .map(async (name) => ((await stat(`${root}/${name}/.git`).catch(() => null)) ? `${root}/${name}` : null))
  )
  return found.filter((path): path is string => path !== null).slice(0, REPOS_MAX)
}

/** Commits authored since a time, newest first, and the files they touched. */
export async function commitsSince(cwd: string, sinceMs: number): Promise<{ commits: Commit[]; files: string[] }> {
  const since = Math.floor(sinceMs / 1000)
  const out = await git(cwd, ['log', `--since=${new Date((since - 60) * 1000).toISOString()}`, `--format=${SEP}%h${SEP}%at${SEP}%s`, '--name-only', `-n${COMMITS_MAX}`])
  const commits: Commit[] = []
  const files = new Set<string>()
  let keep = false
  for (const line of (out ?? '').split('\n')) {
    if (line.startsWith(SEP)) {
      const [, sha, at, ...subject] = line.split(SEP)
      keep = Number(at) >= since
      if (keep && sha) commits.push({ sha, subject: subject.join(SEP) })
    } else if (keep && line) files.add(line)
  }
  return { commits, files: [...files].slice(0, FILES_MAX) }
}
