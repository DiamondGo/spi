import * as electron from 'electron'
import { join, resolve } from 'path'
import * as os from 'os'
import { createApplicationCore, type ApplicationCore, type ApplicationCoreEnvironment, type ApplicationCorePaths } from './applicationCore'

const { app } = electron
// Select identity and lock ownership before loading services or initializing any user state.
app.setName('spi')
if (process.platform === 'linux') app.setDesktopName('spi.desktop')
const ownsInstance = app.requestSingleInstanceLock()
if (!ownsInstance) app.exit(0)
else {
  let core: ApplicationCore | undefined, exiting = false
  const pendingLaunches: Array<{ argv: string[]; cwd: string }> = []
  const secondary = (_event: Electron.Event, argv: string[], cwd: string) => {
    if (exiting || core?.state === 'disposed') return
    if (core?.state === 'started') core.handleLaunch(argv, cwd)
    else pendingLaunches.push({ argv: [...argv], cwd })
  }
  app.on('second-instance', secondary)
  app.on('will-quit', () => {
    exiting = true; app.removeListener('second-instance', secondary)
    void core?.dispose().catch(() => console.error('[sPi] Application cleanup failed'))
  })
  app.whenReady().then(async () => {
    if (exiting) return
    const home = resolve(os.homedir())
    const paths: ApplicationCorePaths = {
      userData: app.getPath('userData'), home,
      dataHome: resolve(process.platform === 'win32'
        ? process.env.LOCALAPPDATA || join(home, 'AppData', 'Local')
        : process.env.XDG_DATA_HOME || join(home, '.local', 'share')),
      mainDirectory: __dirname, resourcesDirectory: process.resourcesPath || __dirname
    }
    const environment: ApplicationCoreEnvironment = {
      platform: process.platform, arch: process.arch, execPath: process.execPath, argv: [...process.argv], cwd: process.cwd(), hostName: os.hostname(),
      traceLifecycle: process.env.SPI_TEST_LIFECYCLE === '1',
      remoteTestMode: !app.isPackaged && ['loopback', 'devtunnels'].includes(process.env.SPI_TEST_REMOTE ?? '') ? process.env.SPI_TEST_REMOTE as 'loopback' | 'devtunnels' : null,
      updateHelper: !app.isPackaged ? process.env.SPI_TEST_UPDATE_HELPER : undefined,
      claudeAdapter: !app.isPackaged ? process.env.SPI_TEST_CLAUDE_ADAPTER : undefined,
      devServerUrl: process.env.ELECTRON_VITE_DEV_SERVER_URL
    }
    const { createApplicationServices } = await import('./applicationServices')
    if (exiting) return
    core = createApplicationCore({ electron, paths, environment, createServices: createApplicationServices,
      onProcessExit(listener) { process.once('exit', listener); return () => process.removeListener('exit', listener) } })
    core.start()
    for (const launch of pendingLaunches.splice(0)) core.handleLaunch(launch.argv, launch.cwd)
  }).catch(async error => {
    console.error('[sPi startup]', error)
    await core?.dispose().catch(() => {})
    app.exit(1)
  })
}
