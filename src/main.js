'use strict';

const {
  app,
  BrowserWindow,
  WebContentsView,
  ipcMain,
  dialog,
  screen,
  Menu,
  protocol,
  powerSaveBlocker,
  shell,
  clipboard,
  ClipboardItem,
  nativeImage,
} = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { performance } = require('node:perf_hooks');

const SRC = __dirname;
// Testmodus (nur aus dem Quellcode heraus, nie im fertigen Paket): keine Vollbild-Sperre.
const DEV_TEST = !app.isPackaged && process.env.HF_TEST === '1';

const MAX_MINUTES = 480;
const EXIT_CODE_LENGTH = 60;
const EXIT_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.cur': 'image/x-icon',
  '.ttf': 'font/ttf',
};

protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);

if (DEV_TEST && process.env.HF_USERDATA) app.setPath('userData', process.env.HF_USERDATA);

let win = null;
let blockers = [];
let helper = null;
let helperRestarts = 0;
let tick = null;
let sleepBlockId = null;
let sess = null; // { pdfPath, name, totalMs, startedAt, exitCode }
let state = {};

// ---------- KI-Browser ----------
// Ein eingebettetes Browserfenster neben dem PDF. Erlaubt sind nur KI-Chats und ihre Login-Seiten,
// damit daraus kein Schlupfloch ins restliche Internet wird.

const CHAT_SITES = [
  { id: 'chatgpt', label: 'ChatGPT', url: 'https://chatgpt.com/' },
  { id: 'claude', label: 'Claude', url: 'https://claude.ai/new' },
  { id: 'gemini', label: 'Gemini', url: 'https://gemini.google.com/app' },
  { id: 'copilot', label: 'Copilot', url: 'https://copilot.microsoft.com/' },
  { id: 'perplexity', label: 'Perplexity', url: 'https://www.perplexity.ai/' },
  { id: 'deepseek', label: 'DeepSeek', url: 'https://chat.deepseek.com/' },
  { id: 'mistral', label: 'Mistral', url: 'https://chat.mistral.ai/' },
];

// Domains (inkl. Subdomains), auf die das KI-Fenster navigieren darf.
const CHAT_HOSTS = [
  'chatgpt.com', 'openai.com',
  'claude.ai', 'claude.com', 'anthropic.com',
  'gemini.google.com', 'accounts.google.com', 'accounts.google.de', 'consent.google.com',
  'copilot.microsoft.com', 'login.microsoftonline.com', 'login.live.com', 'account.live.com',
  'perplexity.ai',
  'deepseek.com',
  'mistral.ai',
  'appleid.apple.com',
  'challenges.cloudflare.com',
];

const CHAT_PARTITION = 'persist:chat';

let chatView = null;
let chatShown = false;
let chatBounds = null;
const chatPopups = new Set();

function chatAllowed(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol === 'about:' || u.protocol === 'blob:' || u.protocol === 'data:') return true;
  if (u.protocol !== 'https:') return false;
  const host = u.hostname.toLowerCase();
  return CHAT_HOSTS.some((h) => host === h || host.endsWith('.' + h));
}

// Erlaubt Navigationen nur auf KI-/Login-Seiten. Gilt für das Seitenfenster und Login-Popups.
function guardChatContents(wc) {
  wc.on('will-navigate', (e, legacyUrl) => {
    const url = (e && e.url) || legacyUrl;
    if (!chatAllowed(url)) e.preventDefault();
  });
  wc.setWindowOpenHandler(({ url }) => {
    if (!chatAllowed(url)) return { action: 'deny' };
    // Login per Popup (z. B. "Mit Google anmelden") muss gehen.
    return {
      action: 'allow',
      overrideBrowserWindowOptions: {
        parent: win,
        width: 520,
        height: 720,
        autoHideMenuBar: true,
        minimizable: false,
        backgroundColor: '#ffffff',
        webPreferences: {
          partition: CHAT_PARTITION,
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          devTools: false,
        },
      },
    };
  });
  wc.on('did-create-window', (child) => {
    chatPopups.add(child);
    child.setMenu(null);
    if (sess && !DEV_TEST) child.setAlwaysOnTop(true, 'screen-saver');
    child.focus();
    if (chatView) child.webContents.setUserAgent(chatView.webContents.getUserAgent());
    guardChatContents(child.webContents);
    child.on('closed', () => chatPopups.delete(child));
  });
}

function chatPopupFocused() {
  for (const p of chatPopups) {
    if (!p.isDestroyed() && p.isFocused()) return true;
  }
  return false;
}

function closeChatPopups() {
  for (const p of chatPopups) {
    if (!p.isDestroyed()) p.destroy();
  }
  chatPopups.clear();
}

function ensureChatView() {
  if (chatView && !chatView.webContents.isDestroyed()) return chatView;
  chatView = new WebContentsView({
    webPreferences: {
      partition: CHAT_PARTITION,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      devTools: false,
      spellcheck: true,
    },
  });
  chatView.setBackgroundColor('#ffffff');
  const wc = chatView.webContents;
  const ses = wc.session;
  // Normale Chrome-Kennung, sonst verweigern manche Logins (Google) eingebettete Browser.
  const ua = app.userAgentFallback.replace(/\s*Electron\/\S+/i, '').replace(/\s*hyperfocus\/\S+/i, '');
  ses.setUserAgent(ua);
  wc.setUserAgent(ua);
  ses.setPermissionRequestHandler((_wc, perm, cb) => {
    cb(perm === 'clipboard-sanitized-write' || perm === 'clipboard-read' || perm === 'media');
  });
  guardChatContents(wc);
  wc.on('render-process-gone', () => {
    if (!wc.isDestroyed()) wc.reload();
  });
  return chatView;
}

function applyChat() {
  if (!win || win.isDestroyed() || !chatView) return;
  const attached = win.contentView.children.includes(chatView);
  const want =
    chatShown && Boolean(sess || DEV_TEST) && chatBounds && chatBounds.width > 0 && chatBounds.height > 0;
  if (want) {
    chatView.setBounds(chatBounds);
    if (!attached) win.contentView.addChildView(chatView);
  } else if (attached) {
    win.contentView.removeChildView(chatView);
  }
}

function hideChat() {
  chatShown = false;
  closeChatPopups();
  applyChat();
}

// ---------- gespeicherter Zustand ----------

const statePath = () => path.join(app.getPath('userData'), 'state.json');

function loadState() {
  try {
    state = JSON.parse(fs.readFileSync(statePath(), 'utf8')) || {};
  } catch {
    state = {};
  }
  if (typeof state.pages !== 'object' || !state.pages) state.pages = {};
  state.sessions = Number(state.sessions) || 0;
  state.minutes = Number(state.minutes) || 0;
}

function saveState() {
  try {
    fs.writeFileSync(statePath(), JSON.stringify(state));
  } catch {
    /* Speichern ist nice-to-have */
  }
}

// ---------- PDF-Prüfung ----------

async function readPdf(pdfPath) {
  if (typeof pdfPath !== 'string' || path.extname(pdfPath).toLowerCase() !== '.pdf') {
    return { ok: false, error: 'Bitte eine PDF-Datei wählen.' };
  }
  let data;
  try {
    data = await fs.promises.readFile(pdfPath);
  } catch {
    return { ok: false, error: 'Die Datei konnte nicht gelesen werden.' };
  }
  if (!data.subarray(0, 1024).includes('%PDF-')) {
    return { ok: false, error: 'Das ist keine gültige PDF-Datei.' };
  }
  return { ok: true, data, name: path.basename(pdfPath) };
}

// ---------- Sperre ----------

function mainDisplay() {
  return screen.getDisplayMatching(win.getBounds());
}

function closeBlockers() {
  for (const b of blockers) {
    if (!b.isDestroyed()) b.destroy();
  }
  blockers = [];
}

// Schwarze Fenster auf allen weiteren Monitoren.
function openBlockers() {
  closeBlockers();
  if (DEV_TEST) return;
  const mainId = mainDisplay().id;
  for (const d of screen.getAllDisplays()) {
    if (d.id === mainId) continue;
    const b = new BrowserWindow({
      x: d.bounds.x,
      y: d.bounds.y,
      width: d.bounds.width,
      height: d.bounds.height,
      frame: false,
      focusable: false,
      skipTaskbar: true,
      resizable: false,
      movable: false,
      minimizable: false,
      backgroundColor: '#0e1013',
      webPreferences: { sandbox: true, contextIsolation: true, devTools: false },
    });
    b.setAlwaysOnTop(true, 'screen-saver');
    b.loadURL('app://hf/blocker.html');
    blockers.push(b);
  }
}

function startHelper() {
  if (process.platform !== 'win32' || helper) return;
  const exe = app.isPackaged
    ? path.join(process.resourcesPath, 'keyblock.exe')
    : path.join(SRC, '..', 'helper', 'keyblock.exe');
  if (!fs.existsSync(exe)) return;
  try {
    const child = spawn(exe, [String(process.pid)], { stdio: 'ignore', windowsHide: true });
    helper = child;
    child.on('error', () => {
      if (helper === child) helper = null;
    });
    child.on('exit', () => {
      if (helper === child) helper = null;
      // Falls der Blocker während der Session stirbt: ein paar Mal neu starten.
      if (sess && helperRestarts < 3) {
        helperRestarts += 1;
        setTimeout(() => sess && startHelper(), 1000);
      }
    });
  } catch {
    helper = null;
  }
}

function stopHelper() {
  const child = helper;
  helper = null;
  if (child) {
    try {
      child.kill();
    } catch {
      /* schon weg */
    }
  }
}

function enforce() {
  if (!sess || !win || win.isDestroyed() || DEV_TEST) return;
  if (win.isMinimized()) win.restore();
  if (!win.isVisible()) win.show();
  if (!win.isKiosk()) win.setKiosk(true);
  win.setAlwaysOnTop(true, 'screen-saver');
  // Ein offenes Login-Popup des KI-Fensters darf den Fokus behalten.
  if (!win.isFocused() && !chatPopupFocused()) {
    win.moveTop();
    win.focus();
  }
}

function lock() {
  helperRestarts = 0;
  if (!DEV_TEST) {
    win.setMinimizable(false);
    win.setKiosk(true);
    win.setAlwaysOnTop(true, 'screen-saver');
    win.focus();
  }
  openBlockers();
  startHelper();
  if (sleepBlockId === null) sleepBlockId = powerSaveBlocker.start('prevent-display-sleep');
  clearInterval(tick);
  tick = setInterval(() => {
    if (!sess) return;
    if (remainingMs() <= 0) endSession('done');
    else enforce();
  }, 400);
}

function unlock() {
  clearInterval(tick);
  tick = null;
  stopHelper();
  closeBlockers();
  if (sleepBlockId !== null) {
    powerSaveBlocker.stop(sleepBlockId);
    sleepBlockId = null;
  }
  if (win && !win.isDestroyed() && !DEV_TEST) {
    win.setAlwaysOnTop(false);
    win.setKiosk(false);
    win.setMinimizable(true);
    win.maximize();
  }
}

// ---------- Session ----------

function remainingMs() {
  return Math.max(0, sess.totalMs - (performance.now() - sess.startedAt));
}

function endSession(reason) {
  if (!sess) return;
  const planned = Math.round(sess.totalMs / 60000);
  const elapsed = Math.min(planned, Math.floor((performance.now() - sess.startedAt) / 60000));
  const minutes = reason === 'done' ? planned : elapsed;
  const name = sess.name;
  sess = null;
  hideChat();
  unlock();
  state.minutes += minutes;
  if (reason === 'done') state.sessions += 1;
  saveState();
  if (reason === 'done') shell.beep();
  if (win && !win.isDestroyed()) {
    win.webContents.send('session:ended', { reason, minutes, planned, name });
  }
}

function newExitCode() {
  let code = '';
  for (let i = 0; i < EXIT_CODE_LENGTH; i += 1) {
    code += EXIT_ALPHABET[crypto.randomInt(EXIT_ALPHABET.length)];
  }
  return code;
}

// ---------- IPC ----------

function registerIpc() {
  ipcMain.handle('state:get', () => {
    let lastPdf = null;
    if (typeof state.lastPdf === 'string' && fs.existsSync(state.lastPdf)) {
      lastPdf = { path: state.lastPdf, name: path.basename(state.lastPdf) };
    }
    return {
      lastPdf,
      lastMinutes: state.lastMinutes || 50,
      sessions: state.sessions,
      minutes: state.minutes,
      maxMinutes: MAX_MINUTES,
      keyblockAvailable: process.platform === 'win32',
    };
  });

  ipcMain.handle('pdf:pick', async () => {
    if (sess) return null;
    const res = await dialog.showOpenDialog(win, {
      title: 'PDF für die Session wählen',
      properties: ['openFile'],
      filters: [{ name: 'PDF', extensions: ['pdf'] }],
    });
    if (res.canceled || !res.filePaths[0]) return null;
    return { path: res.filePaths[0], name: path.basename(res.filePaths[0]) };
  });

  ipcMain.handle('pdf:open', async (_e, pdfPath) => {
    // Während einer Session kann kein anderes PDF geladen werden.
    if (sess) return { ok: false, error: 'Es läuft bereits eine Session.' };
    const res = await readPdf(pdfPath);
    if (!res.ok) return res;
    return { ok: true, name: res.name, data: res.data, page: state.pages[pdfPath] || 1 };
  });

  ipcMain.handle('session:start', (_e, args) => {
    if (sess) return { ok: false, error: 'Es läuft bereits eine Session.' };
    const pdfPath = args && args.pdfPath;
    const minutes = Math.round(Number(args && args.minutes));
    if (typeof pdfPath !== 'string' || !fs.existsSync(pdfPath)) {
      return { ok: false, error: 'PDF nicht gefunden.' };
    }
    if (!(minutes >= 1 && minutes <= MAX_MINUTES)) {
      return { ok: false, error: `Dauer muss zwischen 1 und ${MAX_MINUTES} Minuten liegen.` };
    }
    sess = {
      pdfPath,
      name: path.basename(pdfPath),
      totalMs: minutes * 60000,
      startedAt: performance.now(),
      exitCode: null,
    };
    state.lastPdf = pdfPath;
    state.lastMinutes = minutes;
    saveState();
    lock();
    return { ok: true, totalMs: sess.totalMs };
  });

  ipcMain.handle('session:status', () => {
    if (!sess) return { active: false };
    return {
      active: true,
      remainingMs: remainingMs(),
      totalMs: sess.totalMs,
      keyblock: Boolean(helper),
    };
  });

  ipcMain.on('session:page', (_e, page) => {
    if (!sess) return;
    const n = Math.round(Number(page));
    if (n >= 1) {
      state.pages[sess.pdfPath] = n;
      saveState();
    }
  });

  ipcMain.handle('exit:code', () => {
    if (!sess) return null;
    sess.exitCode = newExitCode();
    return sess.exitCode;
  });

  ipcMain.handle('exit:confirm', (_e, typed) => {
    if (!sess || !sess.exitCode || typeof typed !== 'string') return false;
    const clean = typed.replace(/\s+/g, '').toUpperCase();
    if (clean !== sess.exitCode) return false;
    endSession('abort');
    return true;
  });

  // ---------- KI-Browser ----------

  ipcMain.handle('chat:sites', () => ({
    sites: CHAT_SITES.map(({ id, label }) => ({ id, label })),
    last: typeof state.chatSite === 'string' ? state.chatSite : null,
  }));

  ipcMain.handle('chat:open', (_e, id) => {
    if (!sess && !DEV_TEST) return false;
    const site = CHAT_SITES.find((s) => s.id === id);
    if (!site) return false;
    const view = ensureChatView();
    view.webContents.loadURL(site.url).catch(() => {});
    state.chatSite = site.id;
    saveState();
    chatShown = true;
    applyChat();
    return true;
  });

  // Sichtbar machen/verstecken (z. B. solange der Notausgang offen ist), ohne neu zu laden.
  ipcMain.on('chat:show', (_e, on) => {
    chatShown = Boolean(on) && Boolean(chatView);
    if (!chatShown) closeChatPopups();
    applyChat();
  });

  ipcMain.on('chat:bounds', (_e, r) => {
    if (!r) return;
    const n = (v) => Math.max(0, Math.round(Number(v) || 0));
    chatBounds = { x: n(r.x), y: n(r.y), width: n(r.width), height: n(r.height) };
    applyChat();
  });

  ipcMain.on('chat:nav', (_e, what) => {
    if (!chatView) return;
    const wc = chatView.webContents;
    if (what === 'back' && wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack();
    else if (what === 'reload') wc.reload();
  });

  // Folie als Bild in die Zwischenablage, zum Einfügen im Chat.
  ipcMain.handle('chat:copyImage', async (_e, dataUrl) => {
    const prefix = 'data:image/png;base64,';
    if (typeof dataUrl !== 'string' || !dataUrl.startsWith(prefix)) return false;
    const png = Buffer.from(dataUrl.slice(prefix.length), 'base64');
    if (png.length < 100) return false;
    try {
      await clipboard.write([new ClipboardItem({ 'image/png': new Blob([png], { type: 'image/png' }) })]);
      return true;
    } catch {
      // Ältere Schnittstelle als Ausweichweg.
      if (typeof clipboard.writeImage !== 'function') return false;
      clipboard.writeImage(nativeImage.createFromBuffer(png));
      return true;
    }
  });

  ipcMain.on('app:quit', () => {
    if (!sess) app.quit();
  });
}

// ---------- Fenster ----------

function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 900,
    minHeight: 620,
    show: false,
    backgroundColor: '#0e1013',
    title: 'Hyperfocus',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(SRC, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: false,
      devTools: false,
    },
  });

  const wc = win.webContents;
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  wc.on('will-navigate', (e) => e.preventDefault());
  wc.session.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));

  // Schließen, Minimieren und Fokusverlust laufen während der Session ins Leere.
  win.on('close', (e) => {
    if (sess) e.preventDefault();
  });
  win.on('minimize', () => enforce());
  win.on('blur', () => setTimeout(enforce, 50));
  win.on('leave-full-screen', () => enforce());

  // Sicherheitsnetz: Stürzt die Oberfläche ab, wird die Sperre sofort aufgehoben.
  wc.on('render-process-gone', () => {
    if (sess) endSession('error');
    if (!win.isDestroyed()) wc.reload();
  });

  win.once('ready-to-show', () => {
    if (!DEV_TEST) win.maximize();
    win.show();
  });

  win.loadURL('app://hf/index.html');
}

function registerProtocol() {
  protocol.handle('app', async (req) => {
    let rel;
    try {
      rel = decodeURIComponent(new URL(req.url).pathname);
    } catch {
      return new Response('bad request', { status: 400 });
    }
    if (rel === '/' || rel === '') rel = '/index.html';
    const file = path.normalize(path.join(SRC, rel));
    if (!file.startsWith(SRC + path.sep)) return new Response('forbidden', { status: 403 });
    try {
      const body = await fs.promises.readFile(file);
      const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
      return new Response(body, { headers: { 'content-type': type } });
    } catch {
      return new Response('not found', { status: 404 });
    }
  });
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win && !win.isDestroyed()) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });

  app.whenReady().then(() => {
    Menu.setApplicationMenu(null);
    loadState();
    registerProtocol();
    registerIpc();
    createWindow();

    const rebuild = () => {
      if (sess) openBlockers();
    };
    screen.on('display-added', rebuild);
    screen.on('display-removed', rebuild);
    screen.on('display-metrics-changed', rebuild);

    if (DEV_TEST) require(process.env.HF_HARNESS || '../test/harness.js')({ win, endSession: () => endSession('done'), chatView: () => chatView });
  });

  app.on('window-all-closed', () => app.quit());
  app.on('will-quit', () => stopHelper());
}
