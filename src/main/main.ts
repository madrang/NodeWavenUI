/**
 * The Electron main process of NodeWavenUI. It owns the app:// protocol, the windows, and —
 * stage by stage of the port — every Node service the sandboxed renderers reach through the
 * preload bridge.
 */

import { log } from './logger.js';
import { app, BrowserWindow, ipcMain, Menu, session, type MenuItemConstructorOptions } from 'electron';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { relayRendererConsole } from './diagnostics.js';
import { parseMcpHostArgument, readMcpHostInfo, startMcpHost } from './mcp-host.js';
import { runChatAgentTool } from './tool-runner.js';
import { registerAppProtocol, registerAppProtocolPrivileges, rendererUrl } from './protocol.js';
import { registerProviderCors } from './provider-cors.js';
import { registerServices } from './services.js';
import { registerMcpClientService } from './mcp-client-service.js';
import { sessions } from './session-service.js';
import { registerWindowService } from './window-service.js';
import { registerWorkspaceLink, pushWorkspace } from './workspace-link.js';
import { ensureTray, trayActive } from './tray.js';
import { registerWorkerService, startWorkspaceWorker } from './worker-service.js';
import { readFileSync } from 'node:fs';

registerAppProtocolPrivileges();

/** The absolute path of the app root, one level above the compiled main directory. */
const APP_ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');

/** Creates the launcher window: fixed-size, borderless, transparent. */
function createLauncherWindow(): void {
  const win = new BrowserWindow({
    width: 300,
    height: 120,
    center: true,
    frame: false,
    transparent: true,
    resizable: false,
    title: 'NodeWavenUI',
    icon: join(APP_ROOT, 'icons', 'icon-256.png'),
    webPreferences: {
      preload: join(APP_ROOT, 'src', 'preload', 'app-preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  relayRendererConsole(win, 'launcher');
  void win.loadURL(rendererUrl('index.html'));
  runSmokeProbe(win);
}

/**
 * Runs the `--smoke=<probe>` check of one window: the probe reads the page, prints its answer
 * as one JSON line, and quits the app. It verifies a stage of the port without a live session.
 *
 * @param win The window the probe reads.
 */
function runSmokeProbe(win: BrowserWindow): void {
  const probe = process.argv.find((argument) => argument.startsWith('--smoke='))?.slice('--smoke='.length);
  if (!probe) {
    return;
  }
  const expressions: Record<string, string> = {
    launcher: '(() => ({ screen: !!document.querySelector(\'#screen-launcher\'), button: document.querySelector(\'#select-directory\')?.textContent ?? null, theme: document.documentElement.dataset.theme ?? null }))()',
    assets: '(async () => ({ index: await fetch(\'index.js\').then((r) => r.status + \' \' + (r.headers.get(\'content-type\') ?? \'no-type\')).catch((e) => \'fetch-error \' + String(e)), css: await fetch(\'base.css\').then((r) => r.status + \' \' + (r.headers.get(\'content-type\') ?? \'no-type\')).catch((e) => \'fetch-error \' + String(e)) }))()',
    bridge: '(() => { console.info(\'[probe] relay-test\'); const bridge = globalThis.nodewavenui; if (!bridge) { return Promise.resolve(\'bridge missing\'); } return Promise.all([bridge.app.version(), bridge.app.appRoot(), bridge.fs.list(\'.\').catch((e) => \'list:\' + String(e))]).then((values) => ({ version: values[0], root: values[1], list: values[2] })); })()',
  };
  const expression = expressions[probe];
  if (!expression) {
    // Another probe of the app owns this name, for example the workspace probe of the window service.
    log.smoke.informative(`the launcher knows no probe "${probe}", it stays for another handler.`);
    return;
  }
  win.webContents.once('did-finish-load', () => {
    void win.webContents
      .executeJavaScript(expression)
      .then((value) => {
        log.smoke.informative(`${probe}: ${JSON.stringify(value)}`);
        app.quit();
      })
      .catch((error: unknown) => {
        log.smoke.error(`smoke ${probe} failed: ${String(error)}`);
        app.quit();
      });
  });
}

app.on('window-all-closed', () => {
  // The tray keeps the app alive: the worker core, the MCP host, and the remote control answer on.
  if (trayActive()) {
    return;
  }
  app.quit();
});

void app.whenReady().then(() => {
  registerAppProtocol();
  registerProviderCors(session.defaultSession);
  installAppMenu();
  registerServices();
  registerMcpClientService();
  registerWindowService();
  registerWorkerService();
  registerWorkspaceLink();
  registerToolService();
  if (process.argv.includes('--headless')) {
    startHeadless();
    log.main.informative('main ready (headless): electron %s, node %s', process.versions.electron, process.versions.node);
    return;
  }
  createLauncherWindow();
  log.main.informative('main ready: electron %s, node %s', process.versions.electron, process.versions.node);
});

/**
 * Boots the app without a window: the positional argument names the workspace, and the worker
 * core opens it with the tray holding the app alive. The MCP host answers too when a
 * `--mcp-host` argument runs. A password or legacy workspace cannot open in the worker core,
 * so it logs the refusal and quits.
 */
function startHeadless(): void {
  // The scan skips the executable and the app-path argument, so the first free positional
  // argument names the workspace.
  const positional = process.argv.slice(2).find((argument) => argument.length > 0 && !argument.startsWith('-'));
  if (!positional) {
    log.main.error('the headless start needs a positional workspace path after the flags.');
    app.quit();
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(join(positional, '.nodewavenui.json'), 'utf-8'));
  } catch {
    parsed = null;
  }
  const marker =
    typeof parsed === 'object' && parsed ?
      (parsed as { name?: unknown; storageId?: unknown; storageConfig?: unknown; version?: unknown }) :
      null;
  // Only the plain JSON setup opens without a surface: a password needs an unlock, and the
  // legacy IndexedDB setups die with the renderer profile they lived in.
  if (!marker || marker.storageId !== 'json') {
    log.main.error(`the headless start cannot open "${positional}": it holds no readable plain JSON workspace.`);
    app.quit();
    return;
  }
  ensureTray(() => {
    log.main.notice('the headless start owns no window to show. Use the launcher without --headless to open one.');
  });
  void startMcpHostFromArguments().then((endpoint) => {
    log.main.notice(
      endpoint ? `the MCP host answers on ${endpoint}` : 'the headless start carries no --mcp-host argument, so the MCP host stays off.',
    );
  });
  startWorkspaceWorker({
    directoryPath: positional,
    name: typeof marker.name === 'string' ? marker.name : '',
    storageId: marker.storageId,
    storageConfig: marker.storageConfig,
    password: null,
    appRoot: APP_ROOT,
    // The headless start reads the marker itself, so it hands the core the exact version the marker holds.
    dataVersion: typeof marker.version === 'string' ? marker.version : undefined,
    appVersion: app.getVersion(),
  });
}

/**
 * Starts the MCP host under the `--mcp-host` argument.
 *
 * @returns The endpoint it answers on, or null when no argument runs or the start fails.
 */
async function startMcpHostFromArguments(): Promise<string | null> {
  const config = parseMcpHostArgument(process.argv);
  if (!config) {
    return null;
  }
  try {
    const host = await startMcpHost(config);
    return host.readEndpoint();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log.main.warning(`the MCP host could not start: ${message}`);
    return null;
  }
}

/**
 * Installs the application menu. The framed window shows no custom top bar, so the menu carries
 * the same options the borderless title bar holds: open settings, minimize, and close, beside the
 * edit roles and the developer tools. The settings entry reaches the workspace page through the
 * workspace link; with no workspace open it does nothing.
 */
function installAppMenu(): void {
  const template: MenuItemConstructorOptions[] = [
    ...(process.platform === 'darwin' ? [{ role: 'appMenu' } as MenuItemConstructorOptions] : []),
    {
      label: 'File',
      submenu: [
        {
          label: 'Open Settings',
          accelerator: 'CommandOrControl+,',
          click: () => {
            pushWorkspace('workarea.settings', null);
          },
        },
        { type: 'separator' },
        { role: 'minimize' },
        {
          label: 'Maximize / Restore',
          click: () => {
            const win = BrowserWindow.getFocusedWindow();
            if (!win) {
              return;
            }
            if (win.isMaximized()) {
              win.unmaximize();
              return;
            }
            win.maximize();
          },
        },
        { role: 'close' },
      ],
    },
    {
      label: 'Edit',
      submenu: [{ role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }],
    },
    {
      label: 'View',
      submenu: [{ role: 'toggleDevTools' }],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/** Installs the chat agent tool calls and the MCP host control of the workspace page. */
function registerToolService(): void {
  // The guest of a webview frame binds at the commit of its first document, whatever the address
  // that document ends on.
  sessions.trackGuests();
  // The guest preload of one webview frame announces itself with the token of its address.
  ipcMain.on('nodewavenui:frames:guest', (event, message: unknown) => {
    const token = (message as { token?: unknown } | null)?.token;
    if (typeof token === 'number' && Number.isInteger(token)) {
      sessions.bindGuestContents(token, event.sender);
    }
  });
  // The share switch of one frame title bar gates every debug attach on its guest.
  ipcMain.handle('nodewavenui:frames:share', (_event, change: unknown) => {
    const candidate = change as { id?: unknown; shared?: unknown } | null;
    if (typeof candidate?.id === 'number' && typeof candidate.shared === 'boolean') {
      sessions.setFrameShared(candidate.id, candidate.shared);
    }
    return null;
  });
  // The close control of one frame panel acts as the user principal.
  ipcMain.handle('nodewavenui:frames:closeUser', (_event, call: unknown) => {
    const id = (call as { id?: unknown } | null)?.id;
    if (typeof id !== 'number') {
      throw new Error('The frame close needs a frame id.');
    }
    return sessions.closeChild({ principal: 'user' }, id);
  });
  ipcMain.handle('nodewavenui:tools:call', async (_event, call: unknown) => {
    const candidate = call as { name?: unknown; args?: unknown; source?: unknown } | null;
    if (typeof candidate?.name !== 'string') {
      throw new Error('The tool call needs a name string.');
    }
    const args = typeof candidate.args === 'object' && candidate.args ? (candidate.args as Record<string, unknown>) : {};
    return runChatAgentTool(candidate.name, args, typeof candidate.source === 'string' ? candidate.source : null);
  });
  ipcMain.handle('nodewavenui:mcp:start', () => startMcpHostFromArguments());
  ipcMain.handle('nodewavenui:mcp:info', () => readMcpHostInfo());
}
