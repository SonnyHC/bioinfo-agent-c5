'use strict';

const { app, BrowserWindow, dialog, ipcMain, Menu, net, protocol, session, shell } = require('electron');
const path = require('node:path');
const { APP_ORIGIN, SCHEME, appURL, isWorkbench, externalURL, protocolHandler } = require('./protocol.cjs');
const { installEnvironment } = require('./environment.cjs');
const { inspectRequest } = require('./inspect.cjs');
const { createRunner } = require('./runner.cjs');

app.setName('BioInfoBuddy');
app.enableSandbox();
protocol.registerSchemesAsPrivileged([{ scheme: SCHEME, privileges: {
  standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true,
} }]);

let mainWindow;
let runner;
let fileReader;
let closing = false;
const previews = new Set();
const isolated = { nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true, webviewTag: false };

function openWeb(raw) {
  const url = externalURL(raw);
  if (url) void shell.openExternal(url).catch(() => dialog.showErrorBox('链接打开失败', '请检查系统默认浏览器设置，再重试。'));
}

function guardWindow(win, allowNavigation) {
  const contents = win.webContents;
  contents.on('will-navigate', (event, url) => {
    if (allowNavigation(url)) return;
    event.preventDefault();
    openWeb(url);
  });
  contents.on('will-attach-webview', event => event.preventDefault());
  contents.setWindowOpenHandler(({ url }) => {
    const local = appURL(url);
    if (win === mainWindow && local && /^\/resources\/v1\/(single-cell|spatial)\/figures\/[A-Za-z0-9_-]+\.png$/.test(local.pathname)) {
      const preview = new BrowserWindow({ width: 960, height: 720, title: 'BioInfoBuddy · 原图', autoHideMenuBar: true, webPreferences: isolated });
      previews.add(preview);
      preview.on('closed', () => previews.delete(preview));
      guardWindow(preview, next => next === local.href);
      void preview.loadURL(local.href).catch(() => preview.close());
    } else openWeb(url);
    return { action: 'deny' };
  });
}

function configureSession(ses) {
  ses.setPermissionRequestHandler((_contents, _permission, done) => done(false));
  ses.setPermissionCheckHandler(() => false);
  ses.on('will-download', (event, item, contents) => {
    const url = item.getURL();
    if (contents !== mainWindow?.webContents || !(appURL(url) || url.startsWith('blob:' + APP_ORIGIN + '/'))) {
      event.preventDefault();
      return;
    }
    item.setSaveDialogOptions({ title: '保存文件', defaultPath: path.join(app.getPath('downloads'), path.basename(item.getFilename())) });
    item.once('done', (_event, state) => {
      if (state === 'interrupted') dialog.showErrorBox('保存失败', '请检查目标目录的磁盘空间与写入权限，再次下载。');
    });
  });
}

function configureMenu() {
  const template = [
    ...(process.platform === 'darwin' ? [{ role: 'appMenu' }] : []),
    { label: '文件', submenu: [{ role: process.platform === 'darwin' ? 'close' : 'quit' }] },
    { label: '编辑', submenu: [{ role: 'undo' }, { role: 'redo' }, { type: 'separator' },
      { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }] },
    { label: '显示', submenu: [{ role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { role: 'togglefullscreen' }] },
    { role: 'windowMenu' },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

async function openWorkbench() {
  if (mainWindow && !mainWindow.isDestroyed()) { mainWindow.focus(); return; }
  mainWindow = new BrowserWindow({
    width: 1260, height: 820, minWidth: 640, minHeight: 540, show: false, autoHideMenuBar: true,
    backgroundColor: '#fafbfe', title: 'BioInfoBuddy',
    webPreferences: { ...isolated, preload: path.join(__dirname, 'preload.cjs') },
  });
  const win = mainWindow;
  guardWindow(win, isWorkbench);
  const clearTransfers = () => { void runner.discardPending().catch(() => {}); void fileReader?.reset().catch(() => {}); };
  win.webContents.on('render-process-gone', clearTransfers);
  win.webContents.on('did-start-navigation', details => {
    if (details.isMainFrame && !details.isSameDocument) clearTransfers();
  });
  win.once('closed', clearTransfers);
  win.once('ready-to-show', () => win.show());
  win.on('closed', () => {
    mainWindow = undefined;
    for (const preview of previews) preview.close();
  });
  await win.loadURL(APP_ORIGIN + '/');
}

async function initialize() {
  const root = app.getAppPath();
  // In development Electron may be invoked directly with desktop/main.cjs.
  const project = path.resolve(__dirname, '..');
  const environmentDir = app.isPackaged ? path.join(process.resourcesPath, 'environment') : path.join(project, 'dist', 'desktop-environment');
  const { chatRequest } = await import('../serverless/chat-handler.mjs');
  protocol.handle(SCHEME, protocolHandler({
    client: path.join(app.isPackaged ? root : project, 'dist', 'desktop-client'),
    inspectRequest, chatRequest: body => chatRequest(body, (url, options) => net.fetch(url, { ...options, credentials: 'omit' })),
    fetchFile: url => net.fetch(url),
  }));
  const handleWorkbench = (name, action) => ipcMain.handle(name, (event, ...args) => {
    const frame = event.senderFrame;
    if (event.sender !== mainWindow?.webContents || !frame || frame !== event.sender.mainFrame || !isWorkbench(frame.url)) throw new Error('请从工作台打开。');
    return action(...args);
  });
  handleWorkbench('environment:install', id => installEnvironment(environmentDir, id));
  runner = createRunner(path.join(app.getPath('userData'), 'script-runs'));
  fileReader = require('./file-reader.cjs').createFileReader(path.join(app.getPath('userData'),'file-read-cache'),runner);
  for (const method of ['begin','append','finish','discard','query','member','memberRange','cancel','remove','artifactRange','copyInput']) {
    handleWorkbench('reader:' + method,fileReader[method]);
  }
  for (const method of ['listEnvironments', 'beginInputs', 'appendInput', 'discardInputs', 'start', 'get', 'stop', 'list', 'readArtifact']) {
    handleWorkbench('runner:' + method, runner[method]);
  }
  handleWorkbench('runner:saveArtifact', async (id, name) => {
    const {canceled, filePath} = await dialog.showSaveDialog(mainWindow, {
      title: '保存运行结果', defaultPath: path.join(app.getPath('downloads'), path.basename(name)),
    });
    if (canceled || !filePath) return false;
    await runner.copyArtifact(id, name, filePath);
    return true;
  });
  configureSession(session.defaultSession);
  configureMenu();
  app.on('second-instance', () => {
    if (mainWindow?.isMinimized()) mainWindow.restore();
    void openWorkbench();
  });
  await openWorkbench();
  app.on('activate', () => { void openWorkbench(); });
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('before-quit', event => {
    if (!runner || closing) return;
    event.preventDefault();
    const current = runner;
    closing = true;
    void Promise.allSettled([current.close(),fileReader?.reset()]).finally(() => app.quit());
  });
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
  app.whenReady().then(initialize).catch(() => {
    dialog.showErrorBox('BioInfoBuddy 启动失败', '请重新安装 BioInfoBuddy 后打开。');
    app.quit();
  });
}
