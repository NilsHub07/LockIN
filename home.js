import { apiJson, escapeHtml } from './api.js';

const REDUCED_MOTION = Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);

/* ---------- 1. True 3D Gyroscopic Orbit Recall Field ---------- */
function initGravityField() {
  const canvas = document.querySelector('#gravity-canvas');
  const hero = document.querySelector('.hero-viewport');
  if (!canvas || !hero) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  // 3 tilted 3D orbital rings (wide Saturn-like 16:9 sweep framing the hero below the top bar)
  const RINGS = [
    { rx: 1.0, ry: 1.0, tiltX: 1.02, tiltZ: -0.22, speed: 0.22, color: '#9b83ec', width: 2.3, label: 'Lavender', alpha: 0.62 },
    { rx: 0.88, ry: 0.9, tiltX: 0.88, tiltZ: 0.28, speed: -0.26, color: '#58c08a', width: 2.1, label: 'Mint', alpha: 0.56 },
    { rx: 0.76, ry: 0.78, tiltX: 1.14, tiltZ: 0.08, speed: 0.18, color: '#f0a078', width: 1.8, label: 'Peach', alpha: 0.48 },
  ];

  // Concept satellites placed along the 3 tilted 3D tracks
  const SATELLITES = [
    { text: 'Algebra', ring: 0, angle: 0.2, dot: '#7f65d8', border: '#c4b4f7', sphere: false },
    { text: 'Recall', ring: 0, angle: 1.9, dot: '#7f65d8', border: '#c4b4f7', sphere: false },
    { text: 'Proofs', ring: 0, angle: 3.4, dot: '#7f65d8', border: '#c4b4f7', sphere: false },
    { text: 'Grammar', ring: 0, angle: 5.0, dot: '#7f65d8', border: '#c4b4f7', sphere: false },
    { text: 'Focus', ring: 1, angle: 0.7, dot: '#3ea46f', border: '#9edfb9', sphere: false },
    { text: '2/2', ring: 1, angle: 2.35, dot: '#2b7d52', border: '#87dcb0', sphere: false },
    { text: 'Physics', ring: 1, angle: 4.1, dot: '#3ea46f', border: '#9edfb9', sphere: false },
    { text: 'Energy', ring: 1, angle: 5.45, dot: '#3ea46f', border: '#9edfb9', sphere: false },
    { text: 'Signs', ring: 2, angle: 0.9, dot: '#d0744d', border: '#ffcfb8', sphere: false },
    { text: 'Optics', ring: 2, angle: 2.9, dot: '#c69324', border: '#ffe39a', sphere: false },
    { text: 'Vectors', ring: 2, angle: 4.7, dot: '#d0744d', border: '#ffcfb8', sphere: false },
  ];

  let width = 1280;
  let height = 720;
  let dpr = Math.min(window.devicePixelRatio || 1, 2);
  let camYaw = 0;
  let camPitch = 0;
  let targetYaw = 0;
  let targetPitch = 0;
  let snapUntil = 0;
  let snapStart = 0;
  let ripple = null;
  let scrollY = 0;
  let visible = true;
  let rafId = 0;

  // Ambient 3D floating spheres / dust motes
  const dust = Array.from({ length: 42 }, (_, i) => ({
    angle: (i / 42) * Math.PI * 2,
    elev: (Math.random() - 0.5) * 1.4,
    radiusMult: 0.58 + (i % 5) * 0.14,
    r: 1.8 + (i % 3) * 1.4,
    speed: 0.04 + (i % 4) * 0.015,
    color: ['#b9a7f5', '#7fd6a3', '#ffc5ac', '#ffe39a'][i % 4],
    glossy: i % 4 === 0,
  }));

  function resize() {
    const rect = hero.getBoundingClientRect();
    width = Math.max(320, rect.width);
    height = Math.max(460, rect.height);
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  // Rotate a 3D point on a ring into screen space with real perspective projection
  function project3D(x, y, z, cx, cy, focal) {
    // Apply interactive mouse camera yaw (Y) & pitch (X)
    const cosY = Math.cos(camYaw);
    const sinY = Math.sin(camYaw);
    const x1 = x * cosY + z * sinY;
    const z1 = -x * sinY + z * cosY;

    const cosP = Math.cos(camPitch);
    const sinP = Math.sin(camPitch);
    const y2 = y * cosP - z1 * sinP;
    const z2 = y * sinP + z1 * cosP;

    const scale = focal / Math.max(180, focal + z2);
    return { x: cx + x1 * scale, y: cy + y2 * scale, z: z2, scale };
  }

  function ringPoint3D(ring, theta, baseRadiusX, baseRadiusY, lockBlend) {
    const px = Math.cos(theta) * baseRadiusX * ring.rx;
    const py = Math.sin(theta) * baseRadiusY * ring.ry;
    const tiltX = ring.tiltX * (1 - lockBlend * 0.38) + lockBlend * 0.86;
    const tiltZ = ring.tiltZ * (1 - lockBlend * 0.82);

    // Rotate around X then Z
    const y1 = py * Math.cos(tiltX);
    const z1 = py * Math.sin(tiltX);
    const x2 = px * Math.cos(tiltZ) - y1 * Math.sin(tiltZ);
    const y2 = px * Math.sin(tiltZ) + y1 * Math.cos(tiltZ);
    return { x: x2, y: y2, z: z1 };
  }

  function drawRingSegments(ring, baseRx, baseRy, cx, cy, focal, lockBlend, frontHalf) {
    const segs = 92;
    ctx.save();
    for (let i = 0; i < segs; i += 1) {
      const t0 = (i / segs) * Math.PI * 2;
      const t1 = ((i + 1) / segs) * Math.PI * 2;
      const p0 = ringPoint3D(ring, t0, baseRx, baseRy, lockBlend);
      const p1 = ringPoint3D(ring, t1, baseRx, baseRy, lockBlend);
      const s0 = project3D(p0.x, p0.y, p0.z, cx, cy, focal);
      const s1 = project3D(p1.x, p1.y, p1.z, cx, cy, focal);
      const avgZ = (s0.z + s1.z) * 0.5;
      if (frontHalf ? avgZ >= 0 : avgZ < 0) continue;

      const depthNorm = Math.max(0.18, Math.min(1, 0.62 - avgZ / (baseRx * 1.9)));
      ctx.beginPath();
      ctx.moveTo(s0.x, s0.y);
      ctx.lineTo(s1.x, s1.y);
      ctx.strokeStyle = lockBlend > 0.25 ? '#48b87f' : ring.color;
      ctx.globalAlpha = (frontHalf ? ring.alpha : ring.alpha * 0.42) * depthNorm;
      ctx.lineWidth = ring.width * ((s0.scale + s1.scale) * 0.5) * (frontHalf ? 1.25 : 0.85);
      ctx.lineCap = 'round';
      ctx.stroke();
    }
    ctx.restore();
  }

  function drawSatellite(sat, pos, lockBlend, cx, cy, compact) {
    const s = pos.scale * (compact ? 0.78 : 1);
    const isBack = pos.z > 0;
    const fontSize = Math.max(9.5, Math.round(12.5 * s));
    ctx.save();
    ctx.font = `700 ${fontSize}px 'Nunito', system-ui, sans-serif`;
    const w = ctx.measureText(sat.text).width + 30 * s;
    const h = 29 * s;
    const x = pos.x - w / 2;
    const y = pos.y - h / 2;

    // Gentle safe-zone fade so pills passing behind headline/subtitle never clutter text
    const safeRx = compact ? width * 0.42 : Math.min(width * 0.31, 320);
    const safeRy = compact ? height * 0.28 : Math.min(height * 0.27, 200);
    const nd = Math.hypot((pos.x - cx) / Math.max(1, safeRx), (pos.y - cy) / Math.max(1, safeRy));
    const safeFade = nd < 0.78 ? 0.14 : nd < 1.18 ? 0.14 + ((nd - 0.78) / 0.4) * 0.86 : 1;

    // Real atmospheric depth fade for pills swinging behind the rings
    const depthAlpha = isBack ? Math.max(0.28, 0.56 - pos.z / 760) : Math.min(0.98, 0.8 + (1 - pos.scale) * 0.1 + 0.15);
    ctx.globalAlpha = depthAlpha * safeFade;
    ctx.shadowColor = lockBlend > 0.25 ? 'rgba(62, 164, 111, 0.28)' : 'rgba(46, 37, 59, 0.14)';
    ctx.shadowBlur = isBack || safeFade < 0.5 ? 4 : 18 * s;
    ctx.shadowOffsetY = 6 * s;

    ctx.fillStyle = lockBlend > 0.3 ? 'rgba(232, 249, 239, 0.96)' : 'rgba(255, 255, 255, 0.9)';
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, h * 0.5);
    ctx.fill();

    ctx.shadowColor = 'transparent';
    ctx.lineWidth = Math.max(1, 1.3 * s);
    ctx.strokeStyle = lockBlend > 0.3 ? '#58c08a' : sat.border;
    ctx.stroke();

    // Specular 3D glossy dot bead
    const dotX = x + 12 * s;
    const dotR = 4.2 * s;
    ctx.beginPath();
    ctx.arc(dotX, pos.y, dotR, 0, Math.PI * 2);
    ctx.fillStyle = lockBlend > 0.3 ? '#2c8e5c' : sat.dot;
    ctx.fill();
    ctx.beginPath();
    ctx.arc(dotX - dotR * 0.3, pos.y - dotR * 0.3, dotR * 0.32, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(255, 255, 255, 0.7)';
    ctx.fill();

    ctx.fillStyle = '#2e253b';
    ctx.textBaseline = 'middle';
    ctx.fillText(sat.text, x + 21 * s, pos.y + 0.5);
    ctx.restore();
  }

  function triggerLockPulse(originX = width * 0.5, originY = height * 0.48) {
    const now = performance.now();
    snapStart = now;
    snapUntil = now + 2600;
    ripple = { x: originX, y: originY, start: now, duration: 1100 };
    const hint = document.querySelector('#hero-hint-text');
    if (hint) {
      hint.innerHTML = '<strong>Locked in · 2/2 mastery orbit!</strong> All 3 rings aligned in sync.';
    }
    if (REDUCED_MOTION) drawFrame(now);
  }

  function drawFrame(now) {
    ctx.clearRect(0, 0, width, height);
    const t = now * 0.001;
    const compact = width < 700;
    const cx = width * 0.5;
    const cy = height * 0.51 - scrollY * 0.03;
    const focal = compact ? 620 : 920;

    // Smoothly interpolate camera tilt toward mouse position before exact projection bounds check
    camYaw += (targetYaw - camYaw) * 0.07;
    camPitch += (targetPitch - camPitch) * 0.07;

    const isSnapping = now < snapUntil;
    const lockBlend = isSnapping
      ? Math.min(1, Math.min((now - snapStart) / 380, (snapUntil - now) / 680))
      : 0;

    // Expand generously across 16:9 widescreen while guaranteeing exact clearance below the sticky top bar
    let baseRx = compact ? width * 0.38 : Math.min(width * 0.445, 760);
    let baseRy = compact ? height * 0.44 : Math.min(height * 0.62, 500);
    const maxSafeX = Math.max(115, width * 0.5 - (compact ? 42 : 76));
    const maxSafeY = Math.max(130, height * 0.5 - (compact ? 36 : 42));

    // Closed-loop exact projection fit check across all 3 tilted rings (with current camera tilt)
    let fitScale = 1;
    for (const ring of RINGS) {
      for (let i = 0; i < 16; i += 1) {
        const theta = (i / 16) * Math.PI * 2;
        const pt = ringPoint3D(ring, theta, baseRx, baseRy, lockBlend);
        const s = project3D(pt.x, pt.y, pt.z, cx, cy, focal);
        const dx = Math.abs(s.x - cx);
        const dy = Math.abs(s.y - cy);
        if (dx > maxSafeX) fitScale = Math.min(fitScale, maxSafeX / dx);
        if (dy > maxSafeY) fitScale = Math.min(fitScale, maxSafeY / dy);
      }
    }
    baseRx *= fitScale;
    baseRy *= fitScale;

    // 1. Ambient 3D floating spheres/dust (behind)
    const projectedDust = dust.map(d => {
      const a = d.angle + t * d.speed;
      const x = Math.cos(a) * baseRx * d.radiusMult * 1.15;
      const z = Math.sin(a) * baseRx * d.radiusMult * 0.85;
      const y = d.elev * baseRy * 0.95 + Math.sin(t * 0.7 + d.angle) * 14;
      return { d, p: project3D(x, y, z, cx, cy, focal) };
    });

    const drawDustItem = ({ d, p }) => {
      ctx.save();
      ctx.globalAlpha = p.z > 0 ? 0.2 : 0.46;
      const rad = Math.max(1.2, d.r * p.scale * (d.glossy ? 1.8 : 1));
      if (d.glossy) {
        const g = ctx.createRadialGradient(p.x - rad * 0.3, p.y - rad * 0.3, rad * 0.1, p.x, p.y, rad);
        g.addColorStop(0, '#ffffff');
        g.addColorStop(0.55, d.color);
        g.addColorStop(1, 'rgba(46,37,59,0.08)');
        ctx.fillStyle = g;
      } else {
        ctx.fillStyle = d.color;
      }
      ctx.beginPath();
      ctx.arc(p.x, p.y, rad, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    };

    projectedDust.filter(item => item.p.z >= 0).forEach(drawDustItem);

    // 2. Back halves of all 3 tilted 3D orbital rings
    RINGS.forEach(ring => drawRingSegments(ring, baseRx, baseRy, cx, cy, focal, lockBlend, false));

    // Compute 3D positions for satellites (skip 3 extra pills on very narrow mobile screens)
    const activeSats = compact ? SATELLITES.slice(0, 6) : SATELLITES;
    const projectedSats = activeSats.map(sat => {
      const ring = RINGS[sat.ring];
      const theta = sat.angle + t * ring.speed * (1 + lockBlend * 1.45);
      const pt = ringPoint3D(ring, theta, baseRx, baseRy, lockBlend);
      const proj = project3D(pt.x, pt.y, pt.z, cx, cy, focal);
      return { sat, pos: proj };
    }).sort((a, b) => b.pos.z - a.pos.z);

    // 3. Back satellites (pass softly behind the center rings & headline)
    projectedSats.filter(item => item.pos.z >= 0).forEach(item => drawSatellite(item.sat, item.pos, lockBlend, cx, cy, compact));

    // 4. Expanding 3D lock pulse wave on click
    if (ripple) {
      const prog = (now - ripple.start) / ripple.duration;
      if (prog < 1) {
        ctx.save();
        ctx.beginPath();
        ctx.ellipse(ripple.x, ripple.y, 32 + prog * baseRx * 1.35, 18 + prog * baseRy * 0.9, 0, 0, Math.PI * 2);
        ctx.strokeStyle = `rgba(88, 192, 138, ${((1 - prog) * 0.65).toFixed(3)})`;
        ctx.lineWidth = 3 * (1 - prog) + 0.6;
        ctx.stroke();
        ctx.restore();
      } else {
        ripple = null;
      }
    }

    // 5. Front halves of the 3D orbital rings + front satellites + front glossy orbs
    RINGS.forEach(ring => drawRingSegments(ring, baseRx, baseRy, cx, cy, focal, lockBlend, true));
    projectedSats.filter(item => item.pos.z < 0).forEach(item => drawSatellite(item.sat, item.pos, lockBlend, cx, cy, compact));
    projectedDust.filter(item => item.p.z < 0).forEach(drawDustItem);

    if (!REDUCED_MOTION && visible) {
      rafId = requestAnimationFrame(drawFrame);
    }
  }

  resize();
  window.addEventListener('resize', resize);
  hero.addEventListener('pointermove', e => {
    const r = hero.getBoundingClientRect();
    const nx = ((e.clientX - r.left) / Math.max(1, r.width)) * 2 - 1;
    const ny = ((e.clientY - r.top) / Math.max(1, r.height)) * 2 - 1;
    targetYaw = nx * 0.34;
    targetPitch = ny * 0.16;
  });
  hero.addEventListener('pointerleave', () => {
    targetYaw = 0;
    targetPitch = 0;
  });
  hero.addEventListener('click', e => {
    if (e.target.closest('a, button')) return;
    const r = hero.getBoundingClientRect();
    triggerLockPulse(e.clientX - r.left, e.clientY - r.top);
  });

  if ('IntersectionObserver' in window) {
    const io = new IntersectionObserver(entries => {
      visible = Boolean(entries[0]?.isIntersecting);
      if (visible && !REDUCED_MOTION) {
        cancelAnimationFrame(rafId);
        rafId = requestAnimationFrame(drawFrame);
      }
    }, { threshold: 0.05 });
    io.observe(hero);
  }

  window.addEventListener('scroll', () => { scrollY = window.scrollY || 0; }, { passive: true });
  drawFrame(performance.now());
}

/* ---------- 2. 3D Mouse Tilt & Specular Sheen on Homepage Cards ---------- */
function attachCard3D(root = document) {
  if (REDUCED_MOTION) return;
  const selector = '.compare-card, .loop-step-btn, .engine-card, .showcase-card, .bento-card, .arch-node, .arch-flow, .workspace-card, .faq-item, .cta-banner';
  root.querySelectorAll(selector).forEach(card => {
    if (card.dataset.tiltReady) return;
    card.dataset.tiltReady = '1';
    card.classList.add('card-3d');
    const isSubtle = card.matches('.faq-item, .loop-step-btn, .cta-banner');
    const strength = isSubtle ? 2.6 : 5.8;
    const lift = isSubtle ? -2 : -5;
    card.addEventListener('pointermove', e => {
      const r = card.getBoundingClientRect();
      const rx = (e.clientX - r.left) / Math.max(1, r.width);
      const ry = (e.clientY - r.top) / Math.max(1, r.height);
      card.style.setProperty('--mx', `${(rx * 100).toFixed(1)}%`);
      card.style.setProperty('--my', `${(ry * 100).toFixed(1)}%`);
      const px = rx - 0.5;
      const py = ry - 0.5;
      card.style.transform = `perspective(1000px) rotateX(${(-py * strength).toFixed(2)}deg) rotateY(${(px * strength).toFixed(2)}deg) translateY(${lift}px)`;
    });
    card.addEventListener('pointerleave', () => {
      card.style.transform = '';
    });
  });
}

function initCard3DTilt() {
  attachCard3D(document);
}

/* ---------- 3. Scroll Progress & Reveals & Subtle CTA Parallax ---------- */
function initScrollChoreography() {
  const bar = document.querySelector('#scroll-progress');
  const ctaLogo = document.querySelector('#cta-parallax-logo');

  const updateScroll = () => {
    const max = Math.max(1, document.documentElement.scrollHeight - window.innerHeight);
    if (bar) bar.style.width = `${Math.min(100, (window.scrollY / max) * 100).toFixed(2)}%`;
    if (ctaLogo && !REDUCED_MOTION) {
      const rect = ctaLogo.getBoundingClientRect();
      const offset = (window.innerHeight * 0.5 - rect.top) * 0.03;
      ctaLogo.style.transform = `translate3d(0, ${Math.max(-12, Math.min(12, offset)).toFixed(1)}px, 0)`;
    }
  };
  window.addEventListener('scroll', updateScroll, { passive: true });
  updateScroll();

  if (REDUCED_MOTION || !('IntersectionObserver' in window)) return;
  document.documentElement.classList.add('js-anim');
  const reveals = document.querySelectorAll('.reveal');
  const observer = new IntersectionObserver(entries => {
    entries.forEach(entry => {
      if (entry.isIntersecting) {
        entry.target.classList.add('is-visible');
        observer.unobserve(entry.target);
      }
    });
  }, { threshold: 0.14 });
  reveals.forEach(el => observer.observe(el));
}

/* ---------- 4. Interactive 4-Stage Memory Loop ---------- */
const STAGES = [
  {
    code: 'focus_complete()',
    label: 'Stage 1 · Calm Focus Block',
    title: '15:00 Focus Sprint · Quadratic Equations',
    badge: 'Student space · Private',
    badgeClass: 'lavender',
    body: `
      <div class="engine-quote">
        <strong>Session refresher loaded</strong>
        <p style="margin:6px 0 0;color:var(--muted)">Pick 10, 15, 25, 30, or 45 min per subject, pause safely, and track today’s minutes across every class.</p>
      </div>
      <div style="display:flex;justify-content:space-between;font-size:12px;color:var(--muted);font-weight:700">
        <span>Focus progress synced</span><span>15 / 15 min</span>
      </div>
      <div class="engine-mini-bar"><div style="width:100%"></div></div>
    `,
  },
  {
    code: 'memories.add() + files.put()',
    label: 'Stage 2 · Capture Mistake + Reasoning',
    title: 'Concept Gap Recorded · Sign Pair Rule',
    badge: 'Saved to Geniffy',
    badgeClass: 'peach',
    body: `
      <div class="engine-quote warm">
        <strong>Question: Factor x² - 5x + 6</strong>
        <p style="margin:5px 0 0;color:var(--muted)">Reasoning noted: <em>"Picked -6 and +1 because 6 - 1 gives 5."</em></p>
      </div>
      <div style="display:flex;justify-content:space-between;align-items:center;font-size:12px;font-weight:700">
        <span style="color:var(--muted)">Mastery rule target</span>
        <span>○ ○ · Streak 0 of 2</span>
      </div>
    `,
  },
  {
    code: 'briefing_full() + context_full()',
    label: 'Stage 3 · Recall Across Sessions & Restarts',
    title: 'Recalled Before Your Next Check',
    badge: 'Geniffy recall active',
    badgeClass: 'lavender',
    body: `
      <div class="engine-quote">
        <strong>Live Geniffy Context Hint</strong>
        <p style="margin:5px 0 0;color:var(--muted)">Earlier note recalled: check that both factors also multiply to +6, not -6.</p>
      </div>
      <div style="display:flex;justify-content:space-between;align-items:center;font-size:12px;font-weight:700">
        <span style="color:#2b6647">Review #1 correct</span>
        <span>● ○ · Streak 1 of 2</span>
      </div>
      <div class="engine-mini-bar"><div style="width:50%"></div></div>
    `,
  },
  {
    code: 'lockin-class-{id} · Zero PII',
    label: 'Stage 4 · 2/2 Mastered + Anonymized Class Signal',
    title: 'Retired After Two Steady Recalls',
    badge: '2/2 Mastered',
    badgeClass: 'mint',
    body: `
      <div class="engine-quote mint">
        <strong>Student gap retired · Streak 2 of 2</strong>
        <p style="margin:5px 0 0;color:#2b6647">Teacher Insights receives only generalized thinking-trap counts — zero student names or raw quotes.</p>
      </div>
      <div style="display:flex;justify-content:space-between;font-size:12px;font-weight:700;color:#2b6647">
        <span>Student privacy intact</span><span>● ● · Mastered</span>
      </div>
    `,
  },
];

let currentStage = 0;
let autoplay = true;
let cycleTimer = null;

function renderEngineStage() {
  const stage = STAGES[currentStage];
  const box = document.querySelector('#engine-stage-body');
  if (!box) return;
  box.innerHTML = `
    <div>
      <div class="engine-step-label">
        <span>${escapeHtml(stage.label)}</span>
        <span class="engine-code-pill">${escapeHtml(stage.code)}</span>
      </div>
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-top:8px">
        <h3 style="margin:0;font-size:19px">${escapeHtml(stage.title)}</h3>
        <span class="tag ${escapeHtml(stage.badgeClass)}">${escapeHtml(stage.badge)}</span>
      </div>
    </div>
    ${stage.body}
  `;
  document.querySelectorAll('.loop-step-btn').forEach(btn => {
    btn.classList.toggle('active', Number(btn.dataset.stage) === currentStage);
  });
}

function startCycle() {
  clearInterval(cycleTimer);
  if (!autoplay || REDUCED_MOTION) return;
  cycleTimer = setInterval(() => {
    currentStage = (currentStage + 1) % STAGES.length;
    renderEngineStage();
  }, 4400);
}

function initEnginePreview() {
  renderEngineStage();
  startCycle();
  document.querySelectorAll('.loop-step-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      currentStage = Number(btn.dataset.stage);
      renderEngineStage();
      startCycle();
    });
  });
  const toggleBtn = document.querySelector('#engine-autoplay-btn');
  toggleBtn?.addEventListener('click', () => {
    autoplay = !autoplay;
    toggleBtn.textContent = autoplay ? 'Pause auto-step' : 'Auto-play steps';
    if (autoplay) startCycle();
    else clearInterval(cycleTimer);
  });
}

/* ---------- 5. Student / Teacher Feature Showcase ---------- */
const SHOWCASE = {
  student: [
    {
      tint: 'lav',
      tag: 'Full syllabus & focus',
      title: 'All 56 Subjects & Per-Day Timers',
      desc: 'Track chapters across every selected subject, run 15 min Bengali + 30 min English, and launch 15-question Easy/Moderate/Hard tests.',
      visual: `<div style="display:flex;align-items:center;gap:14px"><svg width="64" height="64" viewBox="0 0 80 80" aria-hidden="true"><circle cx="40" cy="40" r="30" fill="none" stroke="#e4dbfd" stroke-width="8"/><circle cx="40" cy="40" r="30" fill="none" stroke="#8971e3" stroke-width="8" stroke-dasharray="138 52" stroke-linecap="round" transform="rotate(-90 40 40)"/><text x="40" y="45" text-anchor="middle" font-size="14" font-weight="800" fill="#2e253b">15:00</text></svg><div class="mini-pill-row" style="margin:0"><span class="mini-pill">Bengali · 15m</span><span class="mini-pill">English · 30m</span></div></div>`,
    },
    {
      tint: 'mint',
      tag: 'Human tutor check-in',
      title: 'Voice Mic, Bengali & Fresh Variants',
      desc: 'Speak your thinking out loud, switch English / বাংলা / Banglish live, and drill fresh variant MCQs instead of repeating the same question.',
      visual: `<div class="mini-pill-row" style="margin:0"><span class="mini-pill">English</span><span class="mini-pill">বাংলা</span><span class="mini-pill">Banglish</span><span class="mini-pill">Speak thinking</span></div>`,
    },
    {
      tint: 'peach',
      tag: 'Visual memory',
      title: 'Memory Board & 5-Min Danger List',
      desc: 'See Active traps (0/2), Almost there (1/2), and Locked in (2/2) at a glance—or hit one button before an exam for your Danger List.',
      visual: `<div class="mini-pill-row" style="margin:0"><span class="mini-pill">Active 0/2</span><span class="mini-pill">Almost 1/2</span><span class="mini-pill">Locked 2/2</span><span class="mini-pill">Danger List</span></div>`,
    },
  ],
  teacher: [
    {
      tint: 'mint',
      tag: 'Shared syllabus',
      title: 'Upload Chapter PDFs & Draft Tests',
      desc: 'Upload chapter notes/PDFs once into your classroom Geniffy space and draft syllabus-grounded 3-question tests in one click.',
      visual: `<div style="display:flex;align-items:center;justify-content:space-between;gap:10px;background:#fff;padding:12px 14px;border-radius:12px;border:1px solid rgba(46,37,59,0.08)"><span style="font-size:12px;font-weight:700;color:#6e6479">Join code</span><strong style="font:800 18px 'Nunito',sans-serif;letter-spacing:2px;color:#2e253b">K7M4XP</strong></div>`,
    },
    {
      tint: 'lav',
      tag: 'Zero-PII insights',
      title: 'Anonymized Top Thinking Mistakes',
      desc: 'See generalized misconception patterns across the class—zero student names, zero raw quotes—paired with a 5-min warm-up plan.',
      visual: `<div class="mini-pill-row" style="margin:0"><span class="mini-pill">No names shown</span><span class="mini-pill">5-min warm-up</span><span class="mini-pill">lockin-class-{id}</span></div>`,
    },
    {
      tint: 'peach',
      tag: 'Actionable',
      title: '1-Click Remediation Lessons',
      desc: 'Click Draft review lesson from any top thinking mistake to pre-fill your lesson composer and send help straight back to students.',
      visual: `<div style="display:grid;gap:7px"><div style="height:9px;border-radius:99px;background:#fff;overflow:hidden"><div style="width:72%;height:100%;background:#9b83ec"></div></div><div style="height:9px;border-radius:99px;background:#fff;overflow:hidden"><div style="width:45%;height:100%;background:#7bd6a3"></div></div><span style="font-size:12px;font-weight:700;color:#6d56c4">Draft review lesson →</span></div>`,
    },
  ],
};

function initFeatureSwitcher() {
  const panel = document.querySelector('#feature-showcase-panel');
  if (!panel) return;
  const render = audience => {
    panel.innerHTML = SHOWCASE[audience].map(item => `
      <article class="card showcase-card">
        <div class="showcase-visual ${escapeHtml(item.tint)}">${item.visual}</div>
        <div>
          <p class="eyebrow" style="margin-bottom:6px">${escapeHtml(item.tag)}</p>
          <h3 style="margin-bottom:6px">${escapeHtml(item.title)}</h3>
          <p>${escapeHtml(item.desc)}</p>
        </div>
      </article>
    `).join('');
    document.querySelectorAll('.feature-switch-btn').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.audience === audience);
    });
    attachCard3D(panel);
  };
  render('student');
  document.querySelectorAll('.feature-switch-btn').forEach(btn => {
    btn.addEventListener('click', () => render(btn.dataset.audience));
  });
}

/* ---------- 6. Dynamic Subject Marquee ---------- */
async function initSubjectMarquee() {
  const track = document.querySelector('#subject-marquee-track');
  if (!track) return;
  let subjects = [
    'Mathematics', 'Physics', 'Chemistry', 'Biology', 'Computer Science',
    'English', 'Bengali', 'Economics', 'Accountancy', 'Business Studies',
    'Environmental Studies', 'Civics', 'Agriculture', 'Fine Arts',
  ];
  try {
    const curr = await apiJson('/api/curriculum');
    const unique = [...new Set(Object.values(curr.subjectsByLevel || {}).flat())].sort();
    if (unique.length >= 12) subjects = unique.slice(0, 26);
  } catch {
    // Keep curated subset of real curriculum subjects when offline.
  }
  const chips = [...subjects, ...subjects].map(s => `<span class="subject-chip">${escapeHtml(s)}</span>`).join('');
  track.innerHTML = chips;
}

/* ---------- 7. Live Session Cards & Geniffy Status ---------- */
async function loadSessionCards() {
  try {
    const session = await apiJson('/api/session');
    const badge = document.querySelector('#home-geniffy-badge');
    if (badge) {
      badge.innerHTML = session.geniffyEnabled
        ? '<span class="live-dot" aria-hidden="true"></span><span>Geniffy Cloud Active</span>'
        : '<span class="live-dot local" aria-hidden="true"></span><span>Study &amp; Classroom</span>';
    }
    if (session.student) {
      const box = document.querySelector('#student-home-actions');
      box.innerHTML = `
        <span class="home-status">Signed in as ${escapeHtml(session.student.name)}</span>
        <a class="primary" href="study.html">Open Study Workspace</a>
        <a class="soft-button" href="student.html">Open Student Classroom</a>
        <a class="workspace-return" href="study.html?mode=register">Create another student profile</a>
      `;
    }
    if (session.teacher) {
      const box = document.querySelector('#teacher-home-actions');
      box.innerHTML = `
        <span class="home-status">Signed in as ${escapeHtml(session.teacher.name)}</span>
        <a class="primary" href="teacher.html">Open Teacher Workspace</a>
        <a class="soft-button" href="teacher.html?view=insights">View Class Insights</a>
        <a class="workspace-return" href="teacher.html?mode=register">Create another teacher profile</a>
      `;
    }
  } catch {
    // Keep default sign-in / create-profile links when offline.
  }
}

/* ---------- 1b. 3D Horizontal Rotating Capability Ring ---------- */
function initStatsRing() {
  const scene = document.querySelector('#stats-ring-scene');
  const track = document.querySelector('#stats-ring-track');
  const hint = document.querySelector('#stats-ring-hint');
  if (!scene || !track) return;

  const cards = Array.from(track.querySelectorAll('.ring-card'));
  const count = cards.length;
  if (!count) return;
  const step = 360 / count;

  let angle = 0;          // current ring rotation (degrees)
  let targetAngle = null; // when a tab is clicked, glide it to front-center
  let activeIdx = -1;
  let hovering = false;
  let lastTs = 0;
  let visible = true;
  let popProgress = cards.map(() => 0); // smooth 0..1 hover pop-out per card

  const getEllipse = () => {
    const w = scene.clientWidth || window.innerWidth;
    if (w < 500) return { rx: Math.max(135, Math.round(w * 0.42)), rz: 90 };
    if (w < 820) return { rx: Math.round(w * 0.43), rz: 140 };
    return { rx: Math.min(600, Math.round(w * 0.44)), rz: 195 };
  };

  const setActive = idx => {
    activeIdx = idx;
    cards.forEach((card, i) => {
      const on = i === idx;
      card.classList.toggle('is-popped', on);
      card.setAttribute('aria-expanded', on ? 'true' : 'false');
    });
    if (idx >= 0) {
      // Choose shortest rotation path bringing card[idx] to 0 deg (front center)
      const desired = -idx * step;
      let delta = ((desired - angle + 540) % 360) - 180;
      targetAngle = angle + delta;
      if (hint) {
        hint.innerHTML = '<strong>Ring paused.</strong> Move your cursor away from the ring to resume spinning.';
      }
    } else {
      targetAngle = null;
      if (hint) {
        hint.textContent = 'Click any tab to pause & pop it out · move your cursor away to resume spinning.';
      }
    }
  };

  cards.forEach((card, idx) => {
    card.setAttribute('aria-expanded', 'false');
    card.addEventListener('click', e => {
      e.stopPropagation();
      if (activeIdx === idx) {
        setActive(-1);
      } else {
        setActive(idx);
      }
    });
  });

  scene.addEventListener('pointerenter', () => { hovering = true; });
  scene.addEventListener('pointerleave', () => {
    hovering = false;
    if (activeIdx >= 0) setActive(-1);
  });
  scene.addEventListener('keydown', e => {
    if (e.key === 'Escape' && activeIdx >= 0) setActive(-1);
  });

  const frame = ts => {
    const dt = lastTs ? Math.min(0.05, (ts - lastTs) / 1000) : 0.016;
    lastTs = ts;
    const { rx, rz } = getEllipse();

    if (activeIdx >= 0 && targetAngle !== null) {
      angle += (targetAngle - angle) * Math.min(1, dt * 8.5);
    } else if (!REDUCED_MOTION && visible) {
      // Slow gently on hover so clicking a passing tab feels effortless
      const speed = hovering ? 3.5 : 13.5;
      angle += speed * dt;
    }

    cards.forEach((card, i) => {
      const targetPop = i === activeIdx ? 1 : 0;
      popProgress[i] += (targetPop - popProgress[i]) * Math.min(1, dt * 10);
      const pop = popProgress[i];

      const deg = angle + i * step;
      const rad = (deg * Math.PI) / 180;
      const sin = Math.sin(rad); // -1 left .. +1 right
      const cos = Math.cos(rad); // +1 front .. -1 back

      // Wide horizontal ellipse: stretches wide across 16:9 without zooming the front card into your face
      const isCompactRing = rx < 220;
      const x = sin * (isCompactRing ? 275 : rx);
      const z = (cos - 0.1) * (isCompactRing ? 80 : rz) + pop * (isCompactRing ? 55 : 120);
      const y = (1 - cos) * (isCompactRing ? 10 : 14) - pop * 12; // subtle curved horizon arc + gentle pop lift
      const yawDeg = sin * (isCompactRing ? 18 : 28) * (1 - pop * 0.85);
      const scale = (isCompactRing ? 0.88 : 0.78) + ((cos + 1) * 0.5) * (isCompactRing ? 0.12 : 0.24) + pop * 0.16;

      // On narrow mobile screens hide rear cards cleanly so nothing slices across front cards
      const depthAlpha = isCompactRing
        ? (cos <= 0.45 ? 0 : Math.min(1, (cos - 0.45) / 0.35))
        : (cos <= -0.35 ? 0.22 : 0.22 + ((cos + 0.35) / 1.35) * 0.78);
      const opacity = activeIdx >= 0 && i !== activeIdx ? depthAlpha * 0.48 : depthAlpha;

      card.style.transform = `translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, ${z.toFixed(1)}px) rotateY(${yawDeg.toFixed(1)}deg) scale(${scale.toFixed(3)})`;
      card.style.opacity = opacity.toFixed(3);
      card.style.zIndex = String(Math.round((cos + 1) * 50) + (i === activeIdx ? 200 : 0));
      card.style.pointerEvents = (isCompactRing ? cos > 0.5 : cos > -0.2) || i === activeIdx ? 'auto' : 'none';
    });

    requestAnimationFrame(frame);
  };

  if ('IntersectionObserver' in window) {
    const io = new IntersectionObserver(entries => {
      visible = Boolean(entries[0]?.isIntersecting);
    }, { threshold: 0.05 });
    io.observe(scene);
  }

  requestAnimationFrame(frame);
}

initGravityField();
initStatsRing();
initCard3DTilt();
initScrollChoreography();
initEnginePreview();
initFeatureSwitcher();
initSubjectMarquee();
loadSessionCards();
