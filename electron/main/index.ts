import path from 'node:path';
import { app, BrowserWindow } from 'electron';
import { loadDesktopDatabase } from './config/desktop-database';
import { runMigrations } from './db/migrate';
import { closeDatabasePool, connectDatabasePool } from './db/pool';
import { RunEngine } from './engine/scheduler';
import { registerIpcHandlers, type IpcRuntimeState } from './ipc/handlers';
import { ProviderManager } from './providers/manager';
import { TeamBoardServer } from './team/team-server';

let mainWindow: BrowserWindow | null = null;

async function bootstrap(): Promise<void> {
  const envDir = app.isPackaged ? app.getPath('userData') : process.cwd();
  const state: IpcRuntimeState = {
    activeProjectId: null,
    activeRunId: null,
    envDir
  };

  const providerManager = new ProviderManager();
  const runEngine = new RunEngine(providerManager);
  const teamServer = new TeamBoardServer(runEngine);

  const envCfg = await loadDesktopDatabase(envDir);
  if (envCfg.configured && envCfg.databaseUrl) {
    try {
      const pool = await connectDatabasePool(envCfg.databaseUrl);
      await runMigrations(pool);
      await providerManager.resetStaleSessionCounts();
      await runEngine.recoverOnStartup();
    } catch (err) {
      console.error('Database startup error:', err);
    }
  }

  registerIpcHandlers({
    getWindow: () => mainWindow,
    providerManager,
    runEngine,
    teamServer,
    state
  });

  app.on('before-quit', async () => {
    runEngine.dispose();
    await teamServer.stop().catch(() => undefined);
  });

  mainWindow = new BrowserWindow({
    width: 1560,
    height: 940,
    minWidth: 1180,
    minHeight: 740,
    title: 'Sudhi AI',
    backgroundColor: '#0b0f17',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', event => event.preventDefault());

  const devUrl = app.isPackaged ? undefined : process.env.ELECTRON_RENDERER_URL;
  if (devUrl) {
    await mainWindow.loadURL(devUrl);
  } else {
    await mainWindow.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow?.isMinimized()) mainWindow.restore();
    mainWindow?.show();
    mainWindow?.focus();
  });
  app.whenReady().then(bootstrap);
}

app.on('window-all-closed', async () => {
  await closeDatabasePool().catch(() => undefined);
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
