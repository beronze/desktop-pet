const { ipcRenderer } = require('electron');

const canvas = document.getElementById('c');
const ctx = canvas.getContext('2d');

// ─── Constants ────────────────────────────────────────────────────────────────
const CANVAS_W   = 120;
const CANVAS_H   = 130;
const PET_CX     = 60;   // pet center x in canvas
const PET_CY     = 68;   // pet center y in canvas
const PET_HW     = 16;   // half-width hitbox
const PET_HH     = 30;   // half-height hitbox  (feet at PET_CY + PET_HH = 98)
const PET_H      = 65;   // physics: CANVAS_H/2 — lands window-bottom at screenH
const GRAVITY    = 0.6;
const WALK_SPEED = 1.5;
const CLIMB_SPEED = 1.4;

// ─── State ────────────────────────────────────────────────────────────────────
const state = {
  x: 100, y: 300,
  vx: 0, vy: 0,
  onGround: false, onWindow: null,
  screenW: 1920, screenH: 1080, windows: [],
  frame: 0, dir: 1,
  mode: 'fall',
  walkTarget: -1,
  idleTimer: randInt(120, 300),
};

const stats = { hunger: 80, happiness: 80, energy: 80 };
const bubble = { text: '', timer: 0 };
const menu   = { visible: false, timer: 0 };

// Climb state
const climb = {
  active:  false,
  wall:    null,     // 'left' | 'right'  (determines rotation direction)
  timer:   0,
  lockedX: null,     // null = screen edge; number = specific x (window edge)
  minY:    8,        // stop climbing when state.y reaches this value
};

// Drag state
const drag = { active: false };

// ─── IPC ──────────────────────────────────────────────────────────────────────
ipcRenderer.on('world-update', (_, data) => {
  state.screenW  = data.screenW;
  state.screenH  = data.screenH;
  state.windows  = data.windows || [];
  // Don't clobber position while pet controls its own movement
  if (!drag.active && !climb.active) {
    state.x = data.petX;
    state.y = data.petY;
  }
});

ipcRenderer.on('drag-ended', (_, { vx, vy }) => {
  drag.active  = false;
  state.vx     = vx;
  state.vy     = vy;
  state.onGround = false;
  state.mode   = 'fall';
});

ipcRenderer.invoke('load-stats').then(saved => {
  if (!saved) return;
  stats.hunger    = clamp(saved.hunger    ?? 80, 0, 100);
  stats.happiness = clamp(saved.happiness ?? 80, 0, 100);
  stats.energy    = clamp(saved.energy    ?? 80, 0, 100);
});

setInterval(() => ipcRenderer.send('save-stats', { ...stats }), 60_000);

// ─── Mouse — drag + interaction ───────────────────────────────────────────────
canvas.addEventListener('mouseenter', () => ipcRenderer.send('enable-mouse'));
canvas.addEventListener('mouseleave', () => {
  if (!drag.active) ipcRenderer.send('disable-mouse');
});

canvas.addEventListener('mousedown', e => {
  if (e.button !== 0) return;

  // If interaction menu is open, let the click handler deal with it
  if (menu.visible) return;

  // Start dragging
  drag.active  = true;
  climb.active = false;
  state.vx = state.vy = 0;
  state.onGround = false;
  state.mode = 'idle';

  ipcRenderer.send('enable-mouse');
  ipcRenderer.send('start-drag', { x: e.offsetX, y: e.offsetY });
});

// Backup mouseup — in case main doesn't catch button release (no koffi)
window.addEventListener('mouseup', e => {
  if (e.button === 0 && drag.active) {
    drag.active = false;
    ipcRenderer.send('stop-drag');
  }
});

canvas.addEventListener('click', e => {
  if (drag.active) return;
  const mx = e.offsetX, my = e.offsetY;

  if (menu.visible) {
    for (const btn of menuButtons()) {
      if ((mx - btn.x) ** 2 + (my - btn.y) ** 2 <= btn.r ** 2) {
        btn.action();
        menu.visible = false;
        return;
      }
    }
    menu.visible = false;
    return;
  }

  if (my >= 38 && my <= 100) {
    menu.visible = true;
    menu.timer   = 240;
    state.mode   = 'idle';
    state.vx     = 0;
  }
});

// ─── Interaction menu ─────────────────────────────────────────────────────────
function menuButtons() {
  return [
    {
      x: 22, y: 52, r: 14, label: '🍖',
      action() {
        stats.hunger = clamp(stats.hunger + 40, 0, 100);
        showBubble(['อร่อยมาก!', 'ขอบคุณนะ~', 'กินเต็มๆ!'][randInt(0, 3)]);
        state.mode = 'sit'; state.idleTimer = 120;
      },
    },
    {
      x: 60, y: 52, r: 14, label: '🎾',
      action() {
        stats.happiness = clamp(stats.happiness + 35, 0, 100);
        stats.energy    = clamp(stats.energy    - 15, 0, 100);
        showBubble(['เล่นด้วยกัน!', 'สนุกมาก!', 'อีกที!'][randInt(0, 3)]);
        state.vy = -10; state.vx = (Math.random() - 0.5) * 6;
        state.mode = 'fall';
      },
    },
    {
      x: 98, y: 52, r: 14, label: '💤',
      action() {
        state.mode = 'sit'; state.idleTimer = 600;
        showBubble(['ฝันดีนะ~', 'งีบแป๊บนึง...', 'ง่วงจัง'][randInt(0, 3)]);
      },
    },
  ];
}

// ─── Speech bubble ─────────────────────────────────────────────────────────────
function showBubble(text) { bubble.text = text; bubble.timer = 200; }

const IDLE_PHRASES = [
  'อรุณสวัสดิ์!', 'วันนี้อากาศดีนะ~', 'ทำงานหนักอย่าลืมพักด้วยนะ',
  'มีแมวมาแอบดู...', 'คิดถึงนาย!', '(>ω<)', '( ˘ ³˘)♥', 'เหม่อลอยอยู่~',
];

// ─── Wall / window-edge climbing ──────────────────────────────────────────────
/**
 * wall = 'left'  → feet face left,  ctx.rotate(+π/2)  → dir=-1 faces "up" wall
 * wall = 'right' → feet face right, ctx.rotate(-π/2)  → dir=+1 faces "up" wall
 *
 * Screen edges:   lockedX = null  (uses 0 or screenW-CANVAS_W)
 * Window edges:   lockedX = specific x (w.left-CANVAS_W  or  w.right)
 */
function startClimbing(wall, lockedX = null, minY = 8) {
  climb.active  = true;
  climb.wall    = wall;
  climb.timer   = randInt(80, 220);
  climb.lockedX = lockedX;
  climb.minY    = minY;
  state.vx  = 0; state.vy = 0;
  state.onGround = false;
  state.mode = 'walk';
  state.dir  = wall === 'left' ? -1 : 1; // face "up" after rotation
  // Always disable mouse during climb — rapid window movement makes
  // mouseleave unreliable, so we force-reset setIgnoreMouseEvents
  ipcRenderer.send('disable-mouse');
  if (Math.random() < 0.6)
    showBubble(['ปีนขึ้นไปดู!', 'สูงจัง~', 'ว้าว!', 'ขึ้นสำรวจ!'][randInt(0, 4)]);
}

function detachFromWall() {
  const was = climb.wall;
  climb.active  = false;
  climb.wall    = null;
  climb.lockedX = null;
  state.vx  = was === 'left' ? 2 + Math.random() * 3 : -(2 + Math.random() * 3);
  state.vy  = -3 - Math.random() * 3;
  state.dir = was === 'left' ? 1 : -1;
  state.mode = 'fall';
  // Explicitly reset — mouseleave may not fire after fast window movement
  ipcRenderer.send('disable-mouse');
  if (Math.random() < 0.5)
    showBubble(['ว่ายยย!', 'สนุก!', 'เย้~'][randInt(0, 3)]);
}

function updateClimbPhysics() {
  const wallX = climb.lockedX !== null
    ? climb.lockedX
    : (climb.wall === 'left' ? 0 : state.screenW - CANVAS_W);

  state.y -= CLIMB_SPEED;
  state.x  = wallX;

  if (state.y <= climb.minY) { state.y = climb.minY; detachFromWall(); return; }
  if (--climb.timer <= 0) { detachFromWall(); return; }

  ipcRenderer.send('move-pet', { x: wallX, y: Math.round(state.y) });
}

// ─── Physics ──────────────────────────────────────────────────────────────────
function getSurfaces() {
  const s = [{ top: state.screenH - PET_H, left: 0, right: state.screenW }];
  for (const w of state.windows)
    if (w.top > 0 && w.top < state.screenH)
      s.push({ top: w.top, left: w.left, right: w.right, windowRect: w });
  return s;
}

function findLandingSurface(px, py, nextY) {
  const petBottom = nextY + PET_H;
  const petLeft   = px + PET_CX - PET_HW;
  const petRight  = px + PET_CX + PET_HW;
  let best = null;
  for (const s of getSurfaces()) {
    if (petRight < s.left || petLeft > s.right) continue;
    if (s.top < py + PET_H) continue;
    if (petBottom >= s.top && state.vy >= 0)
      if (!best || s.top < best.top) best = s;
  }
  return best;
}

function updatePhysics() {
  if (drag.active)   return; // main process controls position during drag
  if (climb.active)  { updateClimbPhysics(); return; }

  state.vy += GRAVITY;
  let nextX = state.x + state.vx;
  let nextY = state.y + state.vy;

  const surface = findLandingSurface(state.x, state.y, nextY);
  if (surface) {
    nextY = surface.top - PET_H;
    state.vy = 0; state.vx = 0;
    state.onGround = true; state.onWindow = surface.windowRect || null;
  } else {
    state.onGround = false; state.onWindow = null;
  }

  nextX = clamp(nextX, 0, state.screenW - CANVAS_W);
  if (Math.abs(nextX - state.x) > 0.5 || Math.abs(nextY - state.y) > 0.5)
    ipcRenderer.send('move-pet', { x: nextX, y: nextY });
  state.x = nextX; state.y = nextY;
}

// ─── Stats ────────────────────────────────────────────────────────────────────
function updateStats() {
  const sleeping = state.mode === 'sit' && state.idleTimer > 300;
  const walking  = state.mode === 'walk';

  if (!sleeping) {
    stats.hunger    = clamp(stats.hunger    - 0.005, 0, 100);
    stats.happiness = clamp(stats.happiness - 0.003, 0, 100);
  }
  stats.energy = sleeping
    ? clamp(stats.energy + 0.05, 0, 100)
    : clamp(stats.energy - (walking ? 0.004 : 0.002), 0, 100);

  if (state.frame % 600 === 0 && !climb.active && !drag.active) {
    if      (stats.hunger < 25)    showBubble(['หิวจัง...', 'อยากกิน 🍖', 'ท้องร้อง~'][randInt(0, 3)]);
    else if (stats.happiness < 25) showBubble(['เหงาจังเลย...', 'เล่นด้วยกันนะ', '(;__;)'][randInt(0, 3)]);
    else if (stats.energy < 25)    showBubble(['ง่วงจัง...', 'ขอนอนแป๊บ 💤', 'หนักตาจัง'][randInt(0, 3)]);
    else if (Math.random() < 0.35) showBubble(IDLE_PHRASES[randInt(0, IDLE_PHRASES.length)]);
  }

  if (bubble.timer > 0) bubble.timer--;
}

// ─── AI Behaviour ─────────────────────────────────────────────────────────────
function updateBehaviour() {
  if (drag.active || climb.active) return;
  if (!state.onGround) { state.mode = 'fall'; return; }

  // Jump off window surfaces occasionally
  if (state.onWindow && Math.random() < 0.002) {
    state.vy = -8; state.vx = (Math.random() - 0.5) * 4; return;
  }

  // ── Climb trigger: screen edges ──
  const atScreenLeft  = state.x <= 2;
  const atScreenRight = state.x >= state.screenW - CANVAS_W - 2;
  if ((atScreenLeft || atScreenRight) && Math.random() < 0.025) {
    startClimbing(atScreenLeft ? 'left' : 'right', null, 8);
    return;
  }

  // ── Climb trigger: window vertical edges ──
  // Pet feet Y in screen coords
  const feetY = state.y + PET_CY + PET_HH; // ≈ state.y + 98
  for (const w of state.windows) {
    // Skip windows whose top is above pet (pet would be inside window)
    if (w.top > feetY + 10) continue;
    // Skip if window is too far above (more than CANVAS_H above feet)
    if (w.bottom < feetY - 10) continue;

    // Pet's right side at window's left edge
    const atWinLeft  = Math.abs((state.x + CANVAS_W) - w.left) < 5;
    // Pet's left side at window's right edge
    const atWinRight = Math.abs(state.x - w.right) < 5;

    if ((atWinLeft || atWinRight) && Math.random() < 0.04) {
      const wall    = atWinLeft ? 'right' : 'left'; // feet face toward window
      const lockedX = atWinLeft ? w.left - CANVAS_W : w.right;
      const minY    = Math.max(8, w.top - CANVAS_H); // climb to just above window top
      startClimbing(wall, lockedX, minY);
      return;
    }
  }

  if (menu.visible && --menu.timer <= 0) menu.visible = false;
  state.idleTimer--;

  if (state.mode === 'sit') {
    if (state.idleTimer <= 0) state.mode = 'idle';
    return;
  }

  if (stats.energy < 12) {
    state.mode = 'sit'; state.idleTimer = 500;
    showBubble('เหนื่อยแล้ว ขอนอนก่อนนะ');
    return;
  }

  if (state.idleTimer <= 0) {
    state.idleTimer = randInt(120, 300);
    const roll = Math.random();
    if (roll < 0.5) {
      state.walkTarget = randInt(20, state.screenW - CANVAS_W - 20);
      state.mode = 'walk';
    } else if (roll < 0.7) {
      state.mode = 'sit';
    } else {
      state.mode = 'idle'; state.walkTarget = -1;
    }
  }

  if (state.mode === 'walk' && state.walkTarget >= 0) {
    const dist  = state.walkTarget - state.x;
    state.dir   = dist > 0 ? 1 : -1;
    state.vx    = state.dir * WALK_SPEED * (stats.energy < 30 ? 0.5 : 1);
    if (Math.abs(dist) < 4) { state.vx = 0; state.mode = 'idle'; state.walkTarget = -1; }
  } else {
    state.vx = 0;
  }
}

// ─── Draw helpers ─────────────────────────────────────────────────────────────
function roundRect(x, y, w, h, r) {
  r = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function drawStatBars() {
  if (drag.active || climb.active) return; // hide when sideways / being grabbed
  const X = 22, W = 76, H = 5, G = 9;
  const bars = [
    { y: 103,     v: stats.hunger,    color: '#f97316' },
    { y: 103 + G, v: stats.happiness, color: '#ec4899' },
    { y: 103 + G * 2, v: stats.energy, color: '#3b82f6' },
  ];
  for (const { y, v, color } of bars) {
    ctx.fillStyle = 'rgba(0,0,0,0.3)';
    roundRect(X, y, W, H, H / 2); ctx.fill();
    const flash = v < 15 && Math.floor(state.frame / 12) % 2 === 0;
    ctx.fillStyle = flash ? '#ef4444' : color;
    if (v > 1) { roundRect(X, y, Math.max(H, W * v / 100), H, H / 2); ctx.fill(); }
  }
  bars.forEach(({ y, color }) => {
    ctx.fillStyle = color;
    ctx.beginPath(); ctx.arc(14, y + H / 2, 3, 0, Math.PI * 2); ctx.fill();
  });
}

function drawBubble() {
  if (bubble.timer <= 0 || !bubble.text) return;
  const elapsed = 200 - bubble.timer;
  const alpha   = Math.min(1, elapsed / 12) * Math.min(1, bubble.timer / 25);

  ctx.font = '10px sans-serif';
  const tw = ctx.measureText(bubble.text).width;
  const bw = tw + 14, bh = 19;
  const bx = clamp(PET_CX - bw / 2, 4, CANVAS_W - bw - 4);
  const by = 6;

  ctx.globalAlpha = alpha;
  ctx.fillStyle   = 'rgba(255,255,255,0.93)';
  roundRect(bx, by, bw, bh, 5); ctx.fill();
  ctx.strokeStyle = '#a78bfa'; ctx.lineWidth = 1;
  roundRect(bx, by, bw, bh, 5); ctx.stroke();
  const tx = clamp(PET_CX, bx + 6, bx + bw - 6);
  ctx.fillStyle = 'rgba(255,255,255,0.93)';
  ctx.beginPath();
  ctx.moveTo(tx - 4, by + bh); ctx.lineTo(tx + 4, by + bh); ctx.lineTo(tx, by + bh + 5);
  ctx.fill();
  ctx.fillStyle = '#4c1d95';
  ctx.fillText(bubble.text, bx + 7, by + bh - 5);
  ctx.globalAlpha = 1;
}

function drawMenuButtons() {
  if (!menu.visible || drag.active || climb.active) return;
  ctx.save();
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  for (const btn of menuButtons()) {
    ctx.fillStyle = 'rgba(0,0,0,0.15)';
    ctx.beginPath(); ctx.arc(btn.x + 1, btn.y + 1, btn.r, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = 'rgba(255,255,255,0.92)';
    ctx.beginPath(); ctx.arc(btn.x, btn.y, btn.r, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = '#8b5cf6'; ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.arc(btn.x, btn.y, btn.r, 0, Math.PI * 2); ctx.stroke();
    ctx.font = '15px sans-serif';
    ctx.fillText(btn.label, btn.x, btn.y + 1);
  }
  ctx.restore();
}

// ─── Draw pet ─────────────────────────────────────────────────────────────────
function drawPet() {
  const f       = state.frame;
  const mode    = (drag.active || climb.active) ? 'walk' : state.mode;
  const sad     = stats.happiness < 30;
  const tired   = stats.energy    < 30;
  const hungry  = stats.hunger    < 30;

  ctx.save();

  // ── Wall climbing: rotate entire pet around its canvas center ──
  if (climb.active) {
    ctx.translate(PET_CX, PET_CY);
    ctx.rotate(climb.wall === 'left' ? Math.PI / 2 : -Math.PI / 2);
    ctx.translate(-PET_CX, -PET_CY);
  }

  // ── Drag: squish effect ──
  if (drag.active) {
    ctx.translate(PET_CX, PET_CY);
    ctx.scale(1.15, 0.85); // squish horizontally
    ctx.translate(-PET_CX, -PET_CY);
  }

  ctx.translate(PET_CX, PET_CY);
  if (state.dir === -1) ctx.scale(-1, 1);

  const bob = mode === 'walk'  ? Math.sin(f * 0.5) * 2
            : mode === 'fall'  ? 0
            : drag.active      ? Math.sin(f * 0.8) * 3  // jiggle when grabbed
            : Math.sin(f * 0.15) * 1;

  const bodyColor = sad ? '#6b7280' : hungry ? '#a78bfa' : '#8b5cf6';
  const darkColor = sad ? '#4b5563' : hungry ? '#7c3aed' : '#6d28d9';

  // body
  ctx.fillStyle = bodyColor;
  ctx.beginPath(); ctx.ellipse(0, 8 + bob, 16, 18, 0, 0, Math.PI * 2); ctx.fill();

  // head
  ctx.beginPath(); ctx.ellipse(0, -10 + bob, 14, 13, 0, 0, Math.PI * 2); ctx.fill();

  // ears
  const earWag   = mode === 'walk' ? Math.sin(f * 0.4) * 3 : 0;
  const earDroop = sad ? 6 : 0;
  ctx.fillStyle = darkColor;
  ctx.beginPath(); ctx.moveTo(-10, -18 + bob); ctx.lineTo(-16 + earDroop, -30 + earWag + bob + earDroop); ctx.lineTo(-4, -20 + bob); ctx.fill();
  ctx.beginPath(); ctx.moveTo( 10, -18 + bob); ctx.lineTo( 16 - earDroop, -30 - earWag + bob + earDroop); ctx.lineTo( 4, -20 + bob); ctx.fill();

  // legs
  ctx.fillStyle = darkColor;
  if (mode === 'walk') {
    const sw = Math.sin(f * 0.5) * 6;
    ctx.beginPath(); ctx.ellipse(-6, 24 + bob + sw, 4, 7, -0.1, 0, Math.PI * 2); ctx.fill();
    ctx.beginPath(); ctx.ellipse( 6, 24 + bob - sw, 4, 7,  0.1, 0, Math.PI * 2); ctx.fill();
  } else {
    ctx.beginPath(); ctx.ellipse(-6, 24 + bob, 4, 7, 0, 0, Math.PI * 2); ctx.fill();
    ctx.beginPath(); ctx.ellipse( 6, 24 + bob, 4, 7, 0, 0, Math.PI * 2); ctx.fill();
  }

  // eyes
  if (mode === 'sit' || tired) {
    ctx.strokeStyle = '#1e1b4b'; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.arc(-5, -11 + bob, 3, Math.PI, 0); ctx.stroke();
    ctx.beginPath(); ctx.arc( 5, -11 + bob, 3, Math.PI, 0); ctx.stroke();
  } else if (sad) {
    ctx.fillStyle = '#1e1b4b';
    ctx.beginPath(); ctx.arc(-5, -10 + bob, 3, 0, Math.PI * 2); ctx.fill();
    ctx.beginPath(); ctx.arc( 5, -10 + bob, 3, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = '#1e1b4b'; ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.moveTo(-8, -17 + bob); ctx.lineTo(-2, -15 + bob); ctx.stroke();
    ctx.beginPath(); ctx.moveTo( 8, -17 + bob); ctx.lineTo( 2, -15 + bob); ctx.stroke();
  } else {
    ctx.fillStyle = '#1e1b4b';
    ctx.beginPath(); ctx.arc(-5, -11 + bob, 3, 0, Math.PI * 2); ctx.fill();
    ctx.beginPath(); ctx.arc( 5, -11 + bob, 3, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = 'white';
    ctx.beginPath(); ctx.arc(-4, -12 + bob, 1, 0, Math.PI * 2); ctx.fill();
    ctx.beginPath(); ctx.arc( 6, -12 + bob, 1, 0, Math.PI * 2); ctx.fill();
  }

  // blush
  if (!sad) {
    ctx.fillStyle = 'rgba(249,168,212,0.45)';
    ctx.beginPath(); ctx.ellipse(-11, -8 + bob, 4, 2.5, 0, 0, Math.PI * 2); ctx.fill();
    ctx.beginPath(); ctx.ellipse( 11, -8 + bob, 4, 2.5, 0, 0, Math.PI * 2); ctx.fill();
  }

  // tail
  const tailSpeed = climb.active ? 1.0 : mode === 'walk' ? 0.8 : sad ? 0.08 : 0.2;
  const tailAmp   = drag.active ? 35 : sad ? 4 : climb.active ? 30 : 20;
  const tailWag   = Math.sin(f * tailSpeed) * tailAmp;
  ctx.save();
  ctx.translate(-8, 20 + bob);
  ctx.strokeStyle = bodyColor; ctx.lineWidth = 5; ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.quadraticCurveTo(-10, 8 + tailWag * 0.3, -6 + tailWag * 0.2, 18);
  ctx.stroke();
  ctx.restore();

  // sleep Zzz
  if (mode === 'sit' && state.idleTimer > 180) {
    const sz = Math.floor(f / 30) % 3;
    ctx.fillStyle = '#a78bfa';
    ctx.font = `${10 + sz * 2}px sans-serif`;
    ctx.fillText('z', 14 + sz, -22 - sz * 3 + bob);
  }

  // drag hearts ♥
  if (drag.active && Math.floor(f / 20) % 3 === 0) {
    ctx.fillStyle = `rgba(249,168,212,${0.4 + Math.sin(f * 0.3) * 0.3})`;
    ctx.font = `${10 + Math.floor(f / 10) % 4}px sans-serif`;
    ctx.fillText('♥', 12, -26 + Math.sin(f * 0.2) * 4);
  }

  ctx.restore();
}

// ─── Main draw ────────────────────────────────────────────────────────────────
function draw() {
  ctx.clearRect(0, 0, CANVAS_W, CANVAS_H);
  drawPet();
  drawStatBars();
  drawBubble();
  drawMenuButtons();
}

// ─── Loop ─────────────────────────────────────────────────────────────────────
function loop() {
  state.frame++;
  updatePhysics();
  updateBehaviour();
  updateStats();
  draw();
  requestAnimationFrame(loop);
}

function randInt(min, max) { return Math.floor(Math.random() * (max - min)) + min; }
function clamp(v, lo, hi)  { return Math.max(lo, Math.min(hi, v)); }

loop();
