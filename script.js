'use strict';

/* =====================================================================
   PortalTab (2-Window Edition) - vanilla HTML / CSS / JS only
   Ender pearl + Nether portals + Minecraft blocks.
   ===================================================================== */
(() => {
  /* ---------------------------- config ---------------------------- */
  const CHANNEL_NAME = 'portaltab-sync';
  const HEARTBEAT_MS = 500;          // how often we broadcast our bounds
  const PEER_TIMEOUT_MS = 1500;      // no heartbeat for this long => peer is dead
  const ACK_TIMEOUT_MS = 400;        // sender takes the ball back if no ack
  const HANDOFF_MAX_AGE_MS = 300;    // receiver ignores handoffs older than this
  const ARRIVAL_COOLDOWN_MS = 150;   // a freshly arrived ball cannot instantly re-portal
  const SIDE_TOLERANCE = 100;        // px gap/overlap allowed between side-by-side windows
  const MIN_OVERLAP = 48;            // min shared vertical px for a portal to open
  const R = 18;                      // ball radius
  const FRAME = 16;                  // wall thickness (drawn)
  const BLOCK = 32;                  // background block size
  const BOUNCE = 0.92;
  const DRAG = 0.18;                 // air drag per second
  const GRAVITY = 1400;
  const MAX_SPEED = 3200;
  const REST_SPEED = 18;

  /* ---------------------------- helpers --------------------------- */
  const $ = (id) => document.getElementById(id);
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const mod = (a, n) => ((a % n) + n) % n;

  function uuid() {
    const c = window.crypto;
    if (c && typeof c.randomUUID === 'function') return c.randomUUID();
    const b = new Uint8Array(16);
    if (c && c.getRandomValues) c.getRandomValues(b);
    else b.forEach((_, i) => { b[i] = Math.random() * 256; });
    b[6] = (b[6] & 15) | 64;
    b[8] = (b[8] & 63) | 128;
    const h = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  }

  function mulberry32(seed) {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function hash2(x, y) {
    let h = (Math.imul(x, 374761393) + Math.imul(y, 668265263)) | 0;
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    h ^= h >>> 16;
    return h >>> 0;
  }

  /* ----------------------- identity & geometry -------------------- */
  const myId = uuid();
  const shortId = myId.slice(0, 8).toUpperCase();

  // Local viewport -> shared desktop (screen) space.
  // x/y are the screen position of the viewport's top-left corner.
  function getWindowBounds(id) {
    const chromeOffsetY = window.outerHeight - window.innerHeight;
    return {
      id,
      x: window.screenX,
      y: window.screenY + chromeOffsetY,
      width: window.innerWidth,
      height: window.innerHeight,
      timestamp: Date.now()
    };
  }

  /* ----------------------------- state ---------------------------- */
  const canvas = $('stage');
  const ctx = canvas.getContext('2d');
  const layer = document.createElement('canvas');   // cached background + walls
  const lctx = layer.getContext('2d');

  let W = 1, H = 1, dpr = 1;
  let layerKey = '';
  let closed = false;
  let gravityOn = false;
  let rafId = 0;
  let last = 0;
  let hudClock = 0;
  let noBallSince = null;
  let currentBallId = null;
  let lastBounds = null;
  let trailAcc = 0;

  const peers = new Map();            // id -> { bounds, lastSeen, hasBall }
  const seenHandoffs = new Set();     // handoffIds we already processed (dedupe)
  const particles = [];
  const samples = [];                 // pointer samples for flick velocity

  const ball = { active: false, id: '', x: 0, y: 0, vx: 0, vy: 0, angle: 0, spin: 0, held: false, arrivedAt: 0 };
  let pending = null;                 // { hid, side, to, sentAt, payload } while waiting for ack
  let ghost = null;                   // { xs, ys, angle, until } half-ball from neighbour window

  /* ---------------------------- channel --------------------------- */
  let channel = null;
  try {
    channel = new BroadcastChannel(CHANNEL_NAME);
  } catch (err) {
    channel = null;
  }

  function send(msg) {
    if (!channel || closed) return;
    try { channel.postMessage(msg); } catch (err) { /* channel closed */ }
  }

  const holdsBall = () => ball.active || pending !== null;

  function broadcastBounds() {
    send({ type: 'bounds', id: myId, bounds: getWindowBounds(myId), hasBall: holdsBall() });
  }

  function validBounds(b) {
    return b && [b.x, b.y, b.width, b.height].every((n) => typeof n === 'number' && isFinite(n));
  }

  function upsertPeer(m) {
    if (!validBounds(m.bounds)) return;
    peers.set(m.id, { bounds: m.bounds, lastSeen: performance.now(), hasBall: !!m.hasBall });
  }

  if (channel) {
    channel.onmessage = (e) => {
      const m = e.data;
      if (!m || typeof m !== 'object' || m.id === myId || typeof m.id !== 'string') return;
      switch (m.type) {
        case 'hello':
          upsertPeer(m);
          broadcastBounds();
          send({ type: 'gravity', id: myId, on: gravityOn });
          break;
        case 'bounds':
          upsertPeer(m);
          break;
        case 'bye':
          peers.delete(m.id);
          break;
        case 'gravity':
          setGravity(!!m.on, false);
          break;
        case 'ghost':
          if (m.to === myId && typeof m.xs === 'number' && typeof m.ys === 'number') {
            ghost = { xs: m.xs, ys: m.ys, angle: m.angle || 0, until: performance.now() + 90 };
          }
          break;
        case 'handoff':
          onHandoff(m);
          break;
        case 'ack':
          onAck(m);
          break;
        case 'reset':
          onReset(m);
          break;
        default:
          break;
      }
    };
  }

  /* ---------------------------- portals --------------------------- */
  // Finds which neighbour (if any) is attached to our left / right edge.
  // y0..y1 is the shared vertical stretch in OUR local viewport coordinates.
  function computePortals(me) {
    const res = { left: null, right: null };
    const myL = me.x, myR = me.x + me.width, myT = me.y, myB = me.y + me.height;
    peers.forEach((p, id) => {
      const b = p.bounds;
      const top = Math.max(myT, b.y);
      const bot = Math.min(myB, b.y + b.height);
      const overlap = bot - top;
      if (overlap < MIN_OVERLAP) return;
      const cand = { peerId: id, y0: top - me.y, y1: bot - me.y, overlap };
      if (Math.abs(b.x - myR) <= SIDE_TOLERANCE) {
        if (!res.right || overlap > res.right.overlap) res.right = cand;
      } else if (Math.abs(b.x + b.width - myL) <= SIDE_TOLERANCE) {
        if (!res.left || overlap > res.left.overlap) res.left = cand;
      }
    });
    return res;
  }

  const portalEls = { left: $('portal-left'), right: $('portal-right') };

  function syncPortalDom(portals) {
    ['left', 'right'].forEach((side) => {
      const p = portals[side];
      const el = portalEls[side];
      const key = p ? `${Math.round(p.y0)}|${Math.round(p.y1)}` : 'off';
      if (el._key === key) return;
      el._key = key;
      if (p) {
        el.style.top = `${p.y0}px`;
        el.style.height = `${p.y1 - p.y0}px`;
        el.classList.add('on');
      } else {
        el.classList.remove('on');
      }
    });
  }

  const inSeg = (p) => !!p && ball.y >= p.y0 && ball.y <= p.y1;

  /* ---------------------------- handoff --------------------------- */
  function sendHandoff(side, portal, me) {
    const hid = uuid();
    const payload = {
      type: 'handoff',
      id: myId,
      to: portal.peerId,
      handoffId: hid,
      sentAt: Date.now(),
      side,
      ball: {
        ballId: ball.id,
        xScreen: me.x + ball.x,      // shared-space X of the ball centre
        yScreen: me.y + ball.y,      // shared-space Y of the ball centre
        vx: ball.vx,
        vy: ball.vy,
        angle: ball.angle,
        spin: ball.spin,
        radius: R
      }
    };
    // Synchronously give up ownership BEFORE anything else can run:
    // from this point on this window will never simulate / send this ball again.
    ball.active = false;
    ball.held = false;
    pending = { hid, side, to: portal.peerId, sentAt: performance.now(), payload };
    send(payload);
    burst(side === 'right' ? W : 0, ball.y, 22, ['#d58cff', '#9b4dff', '#7b2fe8', '#ffffff']);
  }

  function onHandoff(m) {
    if (m.to !== myId || !m.ball || typeof m.handoffId !== 'string') return;
    if (seenHandoffs.has(m.handoffId)) return;               // duplicate message
    seenHandoffs.add(m.handoffId);
    if (seenHandoffs.size > 64) seenHandoffs.delete(seenHandoffs.values().next().value);
    if (Date.now() - m.sentAt > HANDOFF_MAX_AGE_MS) return;  // too old: sender will take it back

    const b = m.ball;
    send({ type: 'ack', id: myId, to: m.id, handoffId: m.handoffId });

    // Never allow two balls: stale (pre-reset) or extra balls are dropped.
    if (ball.active || pending) return;
    if (currentBallId && b.ballId !== currentBallId) return;

    const me = getWindowBounds(myId);
    ball.id = b.ballId;
    currentBallId = b.ballId;
    ball.x = b.xScreen - me.x;
    // Window B may sit lower/higher than A: re-express the shared-space Y in OUR viewport.
    const localY = b.yScreen - me.y;
    ball.y = clamp(localY, R, Math.max(R, H - R));
    ball.vx = b.vx;
    ball.vy = b.vy;
    ball.angle = b.angle;
    ball.spin = b.spin;
    ball.held = false;
    ball.active = true;
    ball.arrivedAt = performance.now();
    ghost = null;
    noBallSince = null;
    burst(m.side === 'right' ? 0 : W, ball.y, 22, ['#d58cff', '#9b4dff', '#7b2fe8', '#ffffff']);
    broadcastBounds();
  }

  function onAck(m) {
    if (m.to !== myId || !pending || pending.hid !== m.handoffId) return;
    const p = peers.get(pending.to);
    if (p) p.hasBall = true;
    pending = null;
  }

  function restorePending() {
    // Receiver never confirmed: take the ball back and bounce it off the wall.
    const side = pending.side;
    ball.active = true;
    ball.x = side === 'right' ? W - R : R;
    ball.vx = side === 'right' ? -Math.abs(pending.payload.ball.vx) : Math.abs(pending.payload.ball.vx);
    ball.vy = pending.payload.ball.vy;
    ball.y = clamp(pending.payload.ball.yScreen - getWindowBounds(myId).y, R, Math.max(R, H - R));
    pending = null;
  }

  function onReset(m) {
    ball.active = false;
    ball.held = false;
    pending = null;
    ghost = null;
    currentBallId = m.ballId || null;
  }

  function spawnBall() {
    ball.id = uuid();
    currentBallId = ball.id;
    const a = (Math.random() < 0.5 ? 0 : Math.PI) + (Math.random() - 0.5) * 1.3;   // mostly horizontal
    const sp = 520 + Math.random() * 240;
    ball.x = W / 2;
    ball.y = H / 2;
    ball.vx = Math.cos(a) * sp;
    ball.vy = Math.sin(a) * sp;
    ball.angle = 0;
    ball.spin = 0;
    ball.held = false;
    ball.active = true;
    ball.arrivedAt = 0;
    pending = null;
    ghost = null;
    noBallSince = null;
    send({ type: 'reset', id: myId, ballId: ball.id });  // tell peers to drop any other ball
    burst(ball.x, ball.y, 18, ['#58e0b8', '#1fb08a', '#ffffff']);
  }

  /* ------------------------ peers / housekeeping ------------------ */
  function pruneStale(now) {
    peers.forEach((p, id) => {
      if (now - p.lastSeen > PEER_TIMEOUT_MS) peers.delete(id);
    });
  }

  function maybeAutoSpawn(now) {
    let anyBall = holdsBall();
    peers.forEach((p) => { if (p.hasBall) anyBall = true; });
    if (anyBall) { noBallSince = null; return; }
    if (noBallSince === null) { noBallSince = now; return; }
    const wait = peers.size ? 1200 : 600;
    if (now - noBallSince < wait) return;
    // Only the window with the smallest id respawns, so we never get two balls.
    for (const id of peers.keys()) if (id < myId) return;
    spawnBall();
  }

  /* ----------------------------- tiles ---------------------------- */
  function makeTile(size, palette, seed, decorate) {
    const c = document.createElement('canvas');
    c.width = c.height = size;
    const g = c.getContext('2d');
    const rnd = mulberry32(seed);
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        g.fillStyle = palette[Math.floor(rnd() * palette.length)];
        g.fillRect(x, y, 1, 1);
      }
    }
    if (decorate) decorate(g, rnd, size);
    return c;
  }

  const PAL = {
    stone: ['#3b3b44', '#40404a', '#35353d', '#44444e', '#383841'],
    cobble: ['#4a4a52', '#3a3a42', '#56565e', '#33333a'],
    dark: ['#26262d', '#2b2b33', '#222228', '#303038'],
    obsidian: ['#14101f', '#1b1330', '#0e0a18', '#241a3d', '#2c1f4f'],
    bedrock: ['#1c1c1c', '#2a2a2a', '#111111', '#3a3a3a', '#0a0a0a'],
    dirt: ['#6b4a2b', '#7a5533', '#5a3d22', '#835b38'],
    grass: ['#4f9d2f', '#5db33a', '#3f8526', '#6bc44a']
  };

  const edgeShade = (g, rnd, s) => {
    g.fillStyle = 'rgba(0,0,0,0.28)';
    g.fillRect(s - 1, 0, 1, s);
    g.fillRect(0, s - 1, s, 1);
    g.fillStyle = 'rgba(255,255,255,0.05)';
    g.fillRect(0, 0, s, 1);
    g.fillRect(0, 0, 1, s);
  };

  const ore = (color, seed) => makeTile(16, PAL.stone, seed, (g, rnd, s) => {
    g.fillStyle = color;
    for (let k = 0; k < 3; k++) {
      const cx = 2 + Math.floor(rnd() * 10);
      const cy = 2 + Math.floor(rnd() * 10);
      g.fillRect(cx, cy, 3, 2);
      g.fillRect(cx + 1, cy + 2, 2, 1);
    }
    edgeShade(g, rnd, s);
  });

  const tilePool = [];
  (function buildTiles() {
    const stones = [1, 2, 3].map((n) => makeTile(16, PAL.stone, 100 + n, edgeShade));
    const cobbles = [1, 2].map((n) => makeTile(16, PAL.cobble, 200 + n, (g, rnd, s) => {
      g.fillStyle = 'rgba(0,0,0,0.35)';
      g.fillRect(0, 5, s, 1); g.fillRect(0, 11, s, 1);
      g.fillRect(6, 0, 1, 5); g.fillRect(11, 6, 1, 5); g.fillRect(4, 12, 1, 4);
      edgeShade(g, rnd, s);
    }));
    const darks = [1, 2].map((n) => makeTile(16, PAL.dark, 300 + n, edgeShade));
    const ores = [ore('#101014', 401), ore('#c9a27a', 402), ore('#f2d24b', 403), ore('#d12a2a', 404), ore('#4be1e8', 405)];
    stones.forEach((t) => { for (let i = 0; i < 8; i++) tilePool.push(t); });
    cobbles.forEach((t) => { for (let i = 0; i < 3; i++) tilePool.push(t); });
    darks.forEach((t) => { for (let i = 0; i < 2; i++) tilePool.push(t); });
    ores.forEach((t) => tilePool.push(t));
  })();

  const frameTiles = {
    obsidian: [1, 2, 3].map((n) => makeTile(8, PAL.obsidian, 500 + n, (g, rnd) => {
      g.fillStyle = '#5b3a9e';
      for (let k = 0; k < 3; k++) g.fillRect(Math.floor(rnd() * 8), Math.floor(rnd() * 8), 1, 1);
    })),
    bedrock: [1, 2, 3].map((n) => makeTile(8, PAL.bedrock, 600 + n)),
    grass: [1, 2, 3].map((n) => makeTile(8, PAL.dirt, 700 + n, (g, rnd) => {
      for (let y = 0; y < 3; y++) {
        for (let x = 0; x < 8; x++) {
          g.fillStyle = PAL.grass[Math.floor(rnd() * PAL.grass.length)];
          g.fillRect(x, y, 1, 1);
        }
      }
      for (let x = 0; x < 8; x++) {
        if (rnd() < 0.5) { g.fillStyle = PAL.grass[Math.floor(rnd() * PAL.grass.length)]; g.fillRect(x, 3, 1, 1); }
      }
    }))
  };

  // Ender pearl sprite
  const pearl = (() => {
    const n = 16;
    const c = document.createElement('canvas');
    c.width = c.height = n;
    const g = c.getContext('2d');
    const rnd = mulberry32(777);
    const shades = ['#0c3b32', '#115e4c', '#16856a', '#1fb08a', '#58e0b8'];
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        const dx = x - 7.5, dy = y - 7.5;
        const d = Math.sqrt(dx * dx + dy * dy);
        if (d > 7.6) continue;
        const hx = x - 5, hy = y - 5;
        const light = 1 - Math.min(1, Math.sqrt(hx * hx + hy * hy) / 12);
        let idx = Math.floor(light * 4.4 + (rnd() - 0.5) * 1.6);
        if (d > 6.2) idx -= 1;
        g.fillStyle = shades[clamp(idx, 0, 4)];
        g.fillRect(x, y, 1, 1);
      }
    }
    g.fillStyle = '#d6fff2';
    g.fillRect(4, 4, 2, 2);
    g.fillStyle = '#0a2a24';
    g.fillRect(9, 10, 3, 2);   // dark swirl so rotation is visible
    g.fillRect(10, 8, 1, 2);
    return c;
  })();

  /* ---------------------------- rendering ------------------------- */
  function resize() {
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    W = Math.max(1, window.innerWidth);
    H = Math.max(1, window.innerHeight);
    [canvas, layer].forEach((c) => {
      c.width = Math.round(W * dpr);
      c.height = Math.round(H * dpr);
    });
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    lctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.imageSmoothingEnabled = false;
    lctx.imageSmoothingEnabled = false;
    layerKey = '';
    if (ball.active) {
      if (ball.x > W - R) ball.x = W - R;     // negative x (ball still entering) is left alone
      if (ball.y > H - R) ball.y = Math.max(R, H - R);
    }
    broadcastBounds();
  }

  function renderLayer(me, portals) {
    const key = [Math.round(me.x), Math.round(me.y), W, H, dpr,
      portals.left ? `${Math.round(portals.left.y0)}-${Math.round(portals.left.y1)}` : 'x',
      portals.right ? `${Math.round(portals.right.y0)}-${Math.round(portals.right.y1)}` : 'x'].join('|');
    if (key === layerKey) return;
    layerKey = key;

    const g = lctx;
    g.clearRect(0, 0, W, H);

    // World blocks are hashed on SHARED screen coordinates, so the cave
    // lines up perfectly between two side-by-side windows.
    const ox = -mod(me.x, BLOCK), oy = -mod(me.y, BLOCK);
    const bx0 = Math.floor(me.x / BLOCK), by0 = Math.floor(me.y / BLOCK);
    for (let j = 0; oy + j * BLOCK < H; j++) {
      for (let i = 0; ox + i * BLOCK < W; i++) {
        const t = tilePool[hash2(bx0 + i, by0 + j) % tilePool.length];
        g.drawImage(t, ox + i * BLOCK, oy + j * BLOCK, BLOCK, BLOCK);
      }
    }
    g.fillStyle = 'rgba(10, 6, 24, 0.38)';
    g.fillRect(0, 0, W, H);

    // Left & right walls, with holes where a portal is open
    g.save();
    g.beginPath();
    g.rect(0, 0, W, H);
    if (portals.left) g.rect(0, portals.left.y0, FRAME, portals.left.y1 - portals.left.y0);
    if (portals.right) g.rect(W - FRAME, portals.right.y0, FRAME, portals.right.y1 - portals.right.y0);
    g.clip('evenodd');
    for (let y = 0, k = 0; y < H; y += FRAME, k++) {
      g.drawImage(frameTiles.obsidian[hash2(k, 1) % 3], 0, y, FRAME, FRAME);
      g.drawImage(frameTiles.obsidian[hash2(k, 2) % 3], W - FRAME, y, FRAME, FRAME);
    }
    g.restore();

    // Ceiling (bedrock) and floor (grass)
    for (let x = 0, k = 0; x < W; x += FRAME, k++) {
      g.drawImage(frameTiles.bedrock[hash2(k, 3) % 3], x, 0, FRAME, FRAME);
      g.drawImage(frameTiles.grass[hash2(k, 4) % 3], x, H - FRAME, FRAME, FRAME);
    }

    // soft inner shadow
    const sh = 36;
    const edges = [
      [0, FRAME, 0, FRAME + sh, 0, 0, W, sh + FRAME],
      [0, H - FRAME, 0, H - FRAME - sh, 0, H - FRAME - sh, W, sh],
      [FRAME, 0, FRAME + sh, 0, 0, 0, sh + FRAME, H],
      [W - FRAME, 0, W - FRAME - sh, 0, W - FRAME - sh, 0, sh, H]
    ];
    edges.forEach((e) => {
      const gr = g.createLinearGradient(e[0], e[1], e[2], e[3]);
      gr.addColorStop(0, 'rgba(0,0,0,0.38)');
      gr.addColorStop(1, 'rgba(0,0,0,0)');
      g.fillStyle = gr;
      g.fillRect(e[4], e[5], e[6], e[7]);
    });
  }

  function drawBall(g, x, y, angle, alpha) {
    g.save();
    g.globalAlpha = alpha;
    g.translate(x, y);
    g.shadowColor = 'rgba(88, 224, 184, 0.85)';
    g.shadowBlur = 20;
    g.rotate(angle);
    g.drawImage(pearl, -R, -R, R * 2, R * 2);
    g.restore();
  }

  function render(now, me) {
    ctx.clearRect(0, 0, W, H);
    ctx.drawImage(layer, 0, 0, W, H);

    // particles
    for (let i = 0; i < particles.length; i++) {
      const p = particles[i];
      ctx.globalAlpha = Math.max(0, p.life / p.max);
      ctx.fillStyle = p.color;
      ctx.fillRect(Math.round(p.x), Math.round(p.y), p.size, p.size);
    }
    ctx.globalAlpha = 1;

    if (ball.active) {
      drawBall(ctx, ball.x, ball.y, ball.angle, 1);
      if (ball.held) {
        ctx.lineWidth = 3;
        ctx.strokeStyle = '#000';
        ctx.strokeRect(Math.round(ball.x - R - 5), Math.round(ball.y - R - 5), R * 2 + 10, R * 2 + 10);
      }
    }
    if (ghost && now < ghost.until) {
      drawBall(ctx, ghost.xs - me.x, ghost.ys - me.y, ghost.angle, 1);
    }
  }

  /* --------------------------- particles -------------------------- */
  function addParticle(x, y, vx, vy, life, size, color) {
    if (particles.length > 500) return;
    particles.push({ x, y, vx, vy, life, max: life, size, color });
  }

  function burst(x, y, n, colors) {
    for (let i = 0; i < n; i++) {
      const a = Math.random() * Math.PI * 2;
      const s = 40 + Math.random() * 220;
      addParticle(x, y, Math.cos(a) * s, Math.sin(a) * s, 0.4 + Math.random() * 0.5,
        3 + Math.floor(Math.random() * 3), colors[Math.floor(Math.random() * colors.length)]);
    }
  }

  function updateParticles(dt) {
    let w = 0;
    for (let i = 0; i < particles.length; i++) {
      const p = particles[i];
      p.life -= dt;
      if (p.life <= 0) continue;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.vx *= 0.985;
      p.vy *= 0.985;
      particles[w++] = p;
    }
    particles.length = w;
  }

  function portalParticles(portals, dt) {
    ['left', 'right'].forEach((side) => {
      const p = portals[side];
      if (!p || Math.random() > dt * 28) return;
      const y = p.y0 + Math.random() * (p.y1 - p.y0);
      const dir = side === 'left' ? 1 : -1;
      addParticle(side === 'left' ? 6 : W - 10, y, dir * (20 + Math.random() * 50), (Math.random() - 0.5) * 30,
        0.8 + Math.random() * 0.8, 3 + Math.floor(Math.random() * 2),
        ['#d58cff', '#9b4dff', '#ffffff', '#7b2fe8'][Math.floor(Math.random() * 4)]);
    });
  }

  /* ------------------------------ ball ---------------------------- */
  const WALL_COLORS = { top: ['#3a3a3a', '#1c1c1c'], bottom: ['#5db33a', '#7a5533'], side: ['#2c1f4f', '#5b3a9e'] };

  function hit(kind, x, y) {
    burst(x, y, 7, WALL_COLORS[kind]);
  }

  function updateBall(dt, now, me, portals) {
    if (ball.held) {
      trailAcc += dt;
      return;
    }

    if (gravityOn) ball.vy += GRAVITY * dt;
    const k = Math.exp(-DRAG * dt);
    ball.vx *= k;
    ball.vy *= k;
    ball.x += ball.vx * dt;
    ball.y += ball.vy * dt;
    ball.spin += (((ball.vx / R) * 0.6) - ball.spin) * Math.min(1, dt * 6);
    ball.angle += ball.spin * dt;

    // ceiling / floor
    if (ball.y - R < 0 && ball.vy < 0) {
      ball.y = R; ball.vy = -ball.vy * BOUNCE; hit('top', ball.x, 0);
    }
    if (ball.y + R > H && ball.vy > 0) {
      ball.y = H - R;
      ball.vy = -ball.vy * BOUNCE;
      if (Math.abs(ball.vy) > 120) hit('bottom', ball.x, H);
      if (gravityOn) {
        if (Math.abs(ball.vy) < REST_SPEED) ball.vy = 0;
        ball.vx *= Math.exp(-1.2 * dt);
      }
    }

    const cooled = now - ball.arrivedAt > ARRIVAL_COOLDOWN_MS;

    if (ball.vx > 0) {
      const pr = portals.right;
      if (inSeg(pr)) {
        if (ball.x + R > W) {
          send({ type: 'ghost', id: myId, to: pr.peerId, xs: me.x + ball.x, ys: me.y + ball.y, angle: ball.angle });
        }
        // frame where the centre touches the shared edge => hand the ball over (exactly once)
        if (ball.x >= W && cooled) { sendHandoff('right', pr, me); return; }
      } else if (ball.x + R > W) {
        ball.x = W - R; ball.vx = -ball.vx * BOUNCE; hit('side', W, ball.y);
      }
    } else if (ball.vx < 0) {
      const pl = portals.left;
      if (inSeg(pl)) {
        if (ball.x - R < 0) {
          send({ type: 'ghost', id: myId, to: pl.peerId, xs: me.x + ball.x, ys: me.y + ball.y, angle: ball.angle });
        }
        if (ball.x <= 0 && cooled) { sendHandoff('left', pl, me); return; }
      } else if (ball.x - R < 0) {
        ball.x = R; ball.vx = -ball.vx * BOUNCE; hit('side', 0, ball.y);
      }
    }

    // pearl trail
    trailAcc += dt;
    if (trailAcc > 0.03) {
      trailAcc = 0;
      const sp = Math.hypot(ball.vx, ball.vy);
      if (sp > 80) addParticle(ball.x, ball.y, 0, 0, 0.35, 4, Math.random() < 0.5 ? '#58e0b8' : '#1fb08a');
    }
  }

  /* ----------------------------- input ---------------------------- */
  const listeners = [];
  function on(target, type, fn, opts) {
    target.addEventListener(type, fn, opts);
    listeners.push([target, type, fn, opts]);
  }

  function pushSample(e) {
    samples.push({ x: e.clientX, y: e.clientY, t: e.timeStamp });
    if (samples.length > 8) samples.shift();
  }

  function releaseBall() {
    if (!ball.held) return;
    ball.held = false;
    canvas.classList.remove('grabbing');
    let vx = 0, vy = 0;
    const n = samples.length;
    if (n >= 2 && performance.now() - samples[n - 1].t < 90) {
      const a = samples[0], b = samples[n - 1];
      const dt = (b.t - a.t) / 1000;
      if (dt > 0.01) { vx = (b.x - a.x) / dt; vy = (b.y - a.y) / dt; }
    }
    const sp = Math.hypot(vx, vy);
    if (sp > MAX_SPEED) { vx = (vx / sp) * MAX_SPEED; vy = (vy / sp) * MAX_SPEED; }
    ball.vx = vx;
    ball.vy = vy;
    samples.length = 0;
  }

  on(canvas, 'pointerdown', (e) => {
    if (!ball.active || pending) return;
    if (Math.hypot(e.clientX - ball.x, e.clientY - ball.y) > R * 2.4) return;
    ball.held = true;
    ball.vx = ball.vy = 0;
    samples.length = 0;
    pushSample(e);
    try { canvas.setPointerCapture(e.pointerId); } catch (err) { /* not supported */ }
    canvas.classList.add('grabbing');
    e.preventDefault();
  });
  on(canvas, 'pointermove', (e) => {
    if (ball.held) {
      ball.x = clamp(e.clientX, R, W - R);
      ball.y = clamp(e.clientY, R, H - R);
      pushSample(e);
    } else {
      const over = ball.active && Math.hypot(e.clientX - ball.x, e.clientY - ball.y) <= R * 2.4;
      canvas.classList.toggle('hover', over);
    }
  });
  on(canvas, 'pointerup', releaseBall);
  on(canvas, 'pointercancel', releaseBall);

  const gravBtn = $('btn-gravity');
  function setGravity(v, announce) {
    gravityOn = v;
    gravBtn.classList.toggle('active', v);
    gravBtn.setAttribute('aria-pressed', String(v));
    $('grav-label').textContent = v ? 'Grav on' : 'Grav off';
    if (announce) send({ type: 'gravity', id: myId, on: v });
  }

  const helpEl = $('help');
  const toggleHelp = (show) => helpEl.classList.toggle('hidden', show === undefined ? undefined : !show);

  on($('btn-spawn'), 'click', (e) => { spawnBall(); e.currentTarget.blur(); });
  on(gravBtn, 'click', (e) => { setGravity(!gravityOn, true); e.currentTarget.blur(); });
  on($('btn-help'), 'click', (e) => { toggleHelp(); e.currentTarget.blur(); });
  on($('btn-close-help'), 'click', () => toggleHelp(false));
  on(window, 'keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const k = e.key.toLowerCase();
    if (k === 'r' || k === '1') spawnBall();
    else if (k === 'g' || k === '2') setGravity(!gravityOn, true);
    else if (k === 'h' || k === '3') toggleHelp();
    else if (k === 'escape') toggleHelp(false);
  });
  on(window, 'resize', resize);

  /* ------------------------------- HUD ---------------------------- */
  const hud = {
    id: $('hud-id'), peers: $('hud-peers'), left: $('hud-left'),
    right: $('hud-right'), ball: $('hud-ball'), hint: $('hint')
  };

  function setHud(el, text, cls) {
    const sig = `${text}|${cls}`;
    if (el._sig === sig) return;
    el._sig = sig;
    el.textContent = text;
    if (el !== hud.hint) el.className = `v ${cls || ''}`;
  }

  function updateHud(portals) {
    const n = peers.size;
    setHud(hud.id, shortId, '');
    setHud(hud.peers, n ? `${n} CONNECTED` : 'SEARCHING', n ? 'ok' : 'warn');
    const portalText = (side, p) => (p ? `PORTAL ${side === 'left' ? '<' : '>'} ${p.peerId.slice(0, 4).toUpperCase()}` : 'SOLID WALL');
    setHud(hud.left, portalText('left', portals.left), portals.left ? 'portal' : '');
    setHud(hud.right, portalText('right', portals.right), portals.right ? 'portal' : '');

    let ballText = 'NONE', ballCls = 'bad';
    if (ball.active) { ballText = ball.held ? 'GRABBED' : 'IN THIS WINDOW'; ballCls = 'ok'; }
    else if (pending) { ballText = 'IN TRANSIT'; ballCls = 'portal'; }
    else {
      let elsewhere = false;
      peers.forEach((p) => { if (p.hasBall) elsewhere = true; });
      if (elsewhere) { ballText = 'IN OTHER WINDOW'; ballCls = 'warn'; }
    }
    setHud(hud.ball, ballText, ballCls);

    let hint = '';
    if (!n) hint = 'Open this page in a 2nd window and put the two side by side.';
    else if (!portals.left && !portals.right) hint = 'Snap the windows edge to edge to open the portal.';
    if (hud.hint._hint !== hint) {
      hud.hint._hint = hint;
      hud.hint.textContent = hint;
      hud.hint.classList.toggle('hidden', !hint);
    }
  }

  /* ---------------------------- main loop ------------------------- */
  function boundsChanged(me) {
    const l = lastBounds;
    return !l || l.x !== me.x || l.y !== me.y || l.width !== me.width || l.height !== me.height;
  }

  function step(dt, now) {
    const me = getWindowBounds(myId);
    if (me.width !== W || me.height !== H) resize();
    if (boundsChanged(me)) { lastBounds = me; broadcastBounds(); }

    pruneStale(now);
    const portals = computePortals(me);
    syncPortalDom(portals);

    if (pending && now - pending.sentAt > ACK_TIMEOUT_MS) restorePending();
    maybeAutoSpawn(now);
    if (ball.active) updateBall(dt, now, me, portals);
    portalParticles(portals, dt);
    updateParticles(dt);

    renderLayer(me, portals);
    render(now, me);

    hudClock += dt;
    if (hudClock > 0.1) { hudClock = 0; updateHud(portals); }
  }

  function frame(now) {
    if (closed) return;
    rafId = requestAnimationFrame(frame);
    const dt = Math.min(Math.max((now - last) / 1000, 0), 0.05);   // delta time, clamped
    last = now;
    step(dt, now);
  }

  /* ------------------------ lifecycle / teardown ------------------- */
  const heartbeat = setInterval(() => {
    broadcastBounds();
    pruneStale(performance.now());
  }, HEARTBEAT_MS);

  function shutdown() {
    if (closed) return;
    send({ type: 'bye', id: myId });
    closed = true;
    cancelAnimationFrame(rafId);
    clearInterval(heartbeat);
    listeners.forEach(([t, type, fn, opts]) => t.removeEventListener(type, fn, opts));
    listeners.length = 0;
    if (channel) { channel.onmessage = null; channel.close(); }
  }
  window.addEventListener('beforeunload', shutdown);
  window.addEventListener('pagehide', shutdown);

  /* ------------------------------ boot ---------------------------- */
  resize();
  if (!channel) {
    setHud(hud.peers, 'NO BROADCAST API', 'bad');
  }
  send({ type: 'hello', id: myId, bounds: getWindowBounds(myId), hasBall: false });
  last = performance.now();
  rafId = requestAnimationFrame(frame);

  // tiny read-only hook so the logic can be verified from automated tests
  window.__portalTab = {
    snapshot: () => ({
      id: myId,
      ball: { active: ball.active, pending: !!pending, x: ball.x, y: ball.y, vx: ball.vx, vy: ball.vy },
      peers: peers.size,
      portals: (() => { const p = computePortals(getWindowBounds(myId)); return { left: !!p.left, right: !!p.right }; })()
    }),
    spawn: spawnBall
  };
})();
