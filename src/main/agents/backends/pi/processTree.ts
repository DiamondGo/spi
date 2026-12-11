import { execFile, type ChildProcess } from 'child_process'
import { readFileSync, readdirSync } from 'fs'

const SNAPSHOT_TIMEOUT_MS = 1500
interface ProcessRow { pid: number; ppid: number; pgid: number; started?: string }

function run(command: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout: SNAPSHOT_TIMEOUT_MS, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => error ? reject(error) : resolve(String(stdout)))
  })
}
function linuxProcess(pid: number): ProcessRow | undefined {
  try {
    const text = readFileSync(`/proc/${pid}/stat`, 'utf8'), fields = text.slice(text.lastIndexOf(')') + 2).split(' ')
    return { pid, ppid: Number(fields[1]), pgid: Number(fields[2]), started: fields[19] }
  } catch { return undefined }
}
async function snapshot(): Promise<ProcessRow[]> {
  if (process.platform === 'linux') {
    // Capture birth identity with ancestry, rather than attaching an identity to a potentially reused PID later.
    return readdirSync('/proc').filter(name => /^\d+$/.test(name)).flatMap(name => {
      const row = linuxProcess(Number(name)); return row ? [row] : []
    })
  }
  const rows: ProcessRow[] = []
  for (const line of (await run('ps', ['-A', '-o', 'pid=,ppid=,pgid=,lstart='])).split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line)
    if (match) rows.push({ pid: Number(match[1]), ppid: Number(match[2]), pgid: Number(match[3]), started: match[4] })
  }
  return rows
}
/** Every transitive child of root, from a table captured BEFORE root dies and its children are reparented. */
export function descendantsOf(root: number, rows: readonly ProcessRow[]): ProcessRow[] {
  const byParent = new Map<number, ProcessRow[]>()
  for (const row of rows) {
    const siblings = byParent.get(row.ppid)
    if (siblings) siblings.push(row); else byParent.set(row.ppid, [row])
  }
  const found: ProcessRow[] = [], seen = new Set<number>([root]), queue = [root]
  for (let index = 0; index < queue.length; index++) for (const row of byParent.get(queue[index]) ?? []) {
    if (seen.has(row.pid)) continue
    seen.add(row.pid); found.push(row); queue.push(row.pid)
  }
  return found
}
function sameProcess(row: ProcessRow, latest: ReadonlyMap<number, ProcessRow>): boolean {
  const current = process.platform === 'linux' ? linuxProcess(row.pid) : latest.get(row.pid)
  return !!row.started && current?.started === row.started
}
function signal(row: ProcessRow, name: NodeJS.Signals, latest: ReadonlyMap<number, ProcessRow>): void {
  if (row.pid <= 1 || row.pid === process.pid || !sameProcess(row, latest)) return
  try { process.kill(row.pid, name) } catch { /* Already gone, or not ours. */ }
}

/** Stop only the owned native writer and descendants proven by ancestry + birth identity.
 * Pi bash tools use detached process groups, so killing only the writer or its group leaves orphans.
 * Freeze before taking the table; on Linux freeze identity-checked children too, then take another
 * table for forks already in flight. Table failures still kill the writer and all revalidated children.
 */
export async function killProcessTree(child: ChildProcess): Promise<void> {
  const pid = child.pid
  if (pid === undefined) { child.kill('SIGKILL'); return }
  if (child.exitCode !== null || child.signalCode !== null) return
  if (process.platform === 'win32') {
    try { await run('taskkill', ['/PID', String(pid), '/T', '/F']) } catch { /* Direct kill below is the fallback. */ }
    child.kill('SIGKILL'); return
  }
  // ChildProcess.kill uses the owned process handle and refuses to signal after exit.
  if (!child.kill('SIGSTOP')) { child.kill('SIGKILL'); return }
  const owned = new Map<number, ProcessRow>()
  let latest = new Map<number, ProcessRow>()
  try {
    for (let pass = 0; pass < 2; pass++) {
      const rows = await snapshot()
      latest = new Map(rows.map(row => [row.pid, row]))
      if (child.exitCode !== null || child.signalCode !== null) break
      for (const row of descendantsOf(pid, rows)) {
        if (owned.has(row.pid)) continue
        owned.set(row.pid, row)
        if (process.platform === 'linux') signal(row, 'SIGSTOP', latest)
      }
    }
  } catch { /* The writer and every child already captured still get cleaned up in finally. */ }
  finally {
    if (process.platform !== 'linux' && owned.size) {
      try { latest = new Map((await snapshot()).map(row => [row.pid, row])) } catch { latest.clear() }
    }
    // Children first, while their ancestry is still intact. Never signal a PID recycled since the snapshot.
    for (const row of [...owned.values()].reverse()) {
      signal(row, 'SIGKILL', latest)
    }
    child.kill('SIGKILL')
  }
}
