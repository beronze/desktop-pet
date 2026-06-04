const { app, BrowserWindow, ipcMain, screen, Tray, Menu, nativeImage } = require('electron');
const path = require('path');
const fs   = require('fs');
const zlib = require('zlib');

let petWindow, tray, pollInterval;

// ─── koffi Win32 (optional — enables window detection + precise drag) ─────────
let K = null; // koffi Win32 handle

function loadKoffi() {
  try {
    const koffi = require('koffi');
    const lib   = koffi.load('user32.dll');

    const RECT = koffi.struct('RECT', {
      left: 'int32', top: 'int32', right: 'int32', bottom: 'int32',
    });

    // Callback proto for EnumWindows
    const WNDENUMPROC = koffi.proto('WNDENUMPROC', 'int', ['void *', 'intptr_t']);

    K = {
      koffi,
      WNDENUMPROC,
      EnumWindows:         lib.func('int   EnumWindows(WNDENUMPROC *lpEnumFunc, intptr_t lParam)'),
      IsWindowVisible:     lib.func('bool  IsWindowVisible(void *hWnd)'),
      GetWindowRect:       lib.func('bool  GetWindowRect(void *hWnd, _Out_ RECT *lpRect)'),
      GetWindowTextLengthW:lib.func('int   GetWindowTextLengthW(void *hWnd)'),
      GetShellWindow:      lib.func('void *GetShellWindow()'),
      GetDesktopWindow:    lib.func('void *GetDesktopWindow()'),
      GetAsyncKeyState:    lib.func('int16_t GetAsyncKeyState(int32_t vKey)'),
    };
    console.log('koffi loaded — window detection active');
    return true;
  } catch (e) {
    console.warn('koffi not available:', e.message, '— screen boundary only');
    return false;
  }
}

function getVisibleWindows() {
  if (!K) return [];
  const windows  = [];
  const shellHwnd   = K.GetShellWindow();
  const desktopHwnd = K.GetDesktopWindow();

  const cb = K.koffi.register((hwnd) => {
    if (hwnd === shellHwnd || hwnd === desktopHwnd) return 1;
    if (!K.IsWindowVisible(hwnd)) return 1;
    if (K.GetWindowTextLengthW(hwnd) === 0) return 1;

    const rect = {};
    K.GetWindowRect(hwnd, rect);
    if (rect.right  - rect.left < 50) return 1;
    if (rect.bottom - rect.top  < 50) return 1;
    if (rect.top < -200) return 1;

    windows.push({ left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom });
    return 1;
  }, K.koffi.pointer(K.WNDENUMPROC));

  try { K.EnumWindows(cb, 0); }
  finally { K.koffi.unregister(cb); }

  return windows;
}

// ─── Tray icon (procedural purple circle PNG) ─────────────────────────────────
function makeTrayIcon() {
  const size = 16;
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[n] = c >>> 0;
  }
  const crc32 = buf => {
    let c = 0xFFFFFFFF;
    for (const b of buf) c = crcTable[(c ^ b) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  };
  const chunk = (type, data) => {
    const t = Buffer.from(type, 'ascii');
    const l = Buffer.alloc(4); l.writeUInt32BE(data.length);
    const r = Buffer.alloc(4); r.writeUInt32BE(crc32(Buffer.concat([t, data])));
    return Buffer.concat([l, t, data, r]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6; // RGBA
  const rowLen = size * 4 + 1;
  const raw = Buffer.alloc(size * rowLen, 0);
  const cx = size / 2, cy = size / 2, r = size / 2 - 1;
  for (let y = 0; y < size; y++) {
    raw[y * rowLen] = 0;
    for (let x = 0; x < size; x++) {
      if ((x - cx) ** 2 + (y - cy) ** 2 <= r * r) {
        const i = y * rowLen + 1 + x * 4;
        raw[i] = 0x8b; raw[i+1] = 0x5c; raw[i+2] = 0xf6; raw[i+3] = 0xff;
      }
    }
  }
  const sig = Buffer.from([137,80,78,71,13,10,26,10]);
  return nativeImage.createFromBuffer(
    Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])
  );
}

// ─── Stats persistence ────────────────────────────────────────────────────────
const statsPath = () => path.join(app.getPath('userData'), 'pet-stats.json');
const loadStats  = () => { try { return JSON.parse(fs.readFileSync(statsPath(), 'utf8')); } catch { return null; } };
const saveStats  = s  => { try { fs.writeFileSync(statsPath(), JSON.stringify(s)); } catch {} };

// ─── Drag state ───────────────────────────────────────────────────────────────
const drag = { active: false, offsetX: 0, offsetY: 0, lastX: 0, lastY: 0, vx: 0, vy: 0 };
let dragInterval = null;

function startDrag(offset) {
  const cursor = screen.getCursorScreenPoint();
  drag.active  = true;
  drag.offsetX = offset.x;
  drag.offsetY = offset.y;
  drag.lastX   = cursor.x;
  drag.lastY   = cursor.y;
  drag.vx = drag.vy = 0;

  clearInterval(dragInterval);
  dragInterval = setInterval(() => {
    if (!petWindow || petWindow.isDestroyed()) return;

    // Auto-stop when left mouse button released (requires koffi)
    if (K) {
      const ks = K.GetAsyncKeyState(0x01); // VK_LBUTTON
      if (!(ks & 0x8000)) { stopDrag(); return; }
    }

    const cur = screen.getCursorScreenPoint();
    drag.vx = cur.x - drag.lastX;
    drag.vy = cur.y - drag.lastY;
    drag.lastX = cur.x;
    drag.lastY = cur.y;

    petWindow.setPosition(Math.round(cur.x - drag.offsetX), Math.round(cur.y - drag.offsetY));
  }, 16);
}

function stopDrag() {
  if (!drag.active) return;
  drag.active = false;
  clearInterval(dragInterval);
  dragInterval = null;
  if (petWindow && !petWindow.isDestroyed()) {
    const vx = Math.max(-12, Math.min(12, drag.vx));
    const vy = Math.max(-15, Math.min(15, drag.vy));
    petWindow.webContents.send('drag-ended', { vx, vy });
    petWindow.setIgnoreMouseEvents(true, { forward: true });
  }
}

// ─── Pet window ───────────────────────────────────────────────────────────────
function createPetWindow() {
  const { width, height } = screen.getPrimaryDisplay().workAreaSize;

  petWindow = new BrowserWindow({
    width: 120, height: 130,
    x: Math.floor(width / 2),
    y: height - 180,
    transparent: true,
    frame: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    focusable: false,
    webPreferences: { nodeIntegration: true, contextIsolation: false },
  });

  petWindow.loadFile('renderer/index.html');
  petWindow.setIgnoreMouseEvents(true, { forward: true });

  ipcMain.on('enable-mouse',  () => petWindow.setIgnoreMouseEvents(false));
  ipcMain.on('disable-mouse', () => petWindow.setIgnoreMouseEvents(true, { forward: true }));
  ipcMain.on('move-pet',  (_, { x, y }) => { if (!petWindow.isDestroyed()) petWindow.setPosition(Math.round(x), Math.round(y)); });
  ipcMain.on('save-stats',  (_, s) => saveStats(s));
  ipcMain.handle('load-stats', () => loadStats());
  ipcMain.on('start-drag', (_, offset) => startDrag(offset));
  ipcMain.on('stop-drag',  () => stopDrag());

  startPolling();
}

function startPolling() {
  loadKoffi();
  const display = screen.getPrimaryDisplay();

  pollInterval = setInterval(() => {
    if (!petWindow || petWindow.isDestroyed()) return;
    if (drag.active) return; // skip world updates while dragging

    const wa = display.workArea;
    const [px, py] = petWindow.getPosition();
    petWindow.webContents.send('world-update', {
      screenW: wa.width,
      screenH: wa.height,
      petX: px, petY: py,
      windows: getVisibleWindows(),
    });
  }, 100);
}

// ─── Tray ─────────────────────────────────────────────────────────────────────
function createTray() {
  tray = new Tray(makeTrayIcon());
  tray.setToolTip('Desktop Pet');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Show / Hide', click: () => petWindow?.isVisible() ? petWindow.hide() : petWindow?.show() },
    { type: 'separator' },
    { label: 'Quit', click: () => app.quit() },
  ]));
}

app.whenReady().then(() => { createPetWindow(); createTray(); });
app.on('window-all-closed', () => { clearInterval(pollInterval); app.quit(); });
