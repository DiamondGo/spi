import { execFile } from 'child_process'
import { existsSync } from 'fs'

function run(command: string, args: string[], timeout = 5000): Promise<string> {
  return new Promise((resolve, reject) => execFile(command, args, { timeout, windowsHide: true }, (error, stdout) => error ? reject(error) : resolve(stdout.trim())))
}
/** Observational launcher discovery; GUI config and userData stay outside this module. */
export async function discoverPi(manualPath: string | null): Promise<string | null> {
  if (manualPath && existsSync(manualPath)) return manualPath
  try {
    const output = await run(process.platform === 'win32' ? 'where' : 'which', [process.platform === 'win32' ? 'pi.cmd' : 'pi'])
    const first = output.split('\n')[0]?.trim()
    if (first && existsSync(first)) return first
  } catch {}
  try {
    const output = process.platform === 'win32'
      ? await run('powershell', ['-NoProfile', '-Command', '(Get-Command pi -ErrorAction SilentlyContinue).Source'], 8000)
      : await run('bash', ['-lc', 'command -v pi'], 8000)
    const first = output.split('\n')[0]?.trim()
    if (first && existsSync(first)) return first
  } catch {}
  return null
}
