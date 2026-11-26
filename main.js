// 반응속도 테스트 — 위에 매달린 공 중 하나가 언제 떨어질지 모름, 주먹 쥐어 잡기
// ?mouse 를 붙이면 카메라 없이 마우스로 테스트 (이동 = 손, 클릭 = 주먹 쥐기)
import { HandTracker } from './tracker.js';

const TOTAL = 20;              // 한 판 낙하 횟수
const SLOTS = 5;               // 위에 매달린 공 개수
const FALL_MS = 1100;          // 매달린 위치 → 화면 아래까지 낙하 시간 (중력 가속)
const GAP_MIN = 700;           // 다음 낙하까지 랜덤 대기 (ms) — 앞 공이 떨어지는 중에도 다음 공이 떨어질 수 있음
const GAP_MAX = 1800;
const BURST_CHANCE = 0.12;     // 이 확률로 곧바로 하나 더 떨어짐 (가끔 연속 낙하)
const BURST_GAP = [250, 450];
const MAX_FALLING = 2;         // 동시에 떨어지는 공은 최대 2개
const REFILL_MS = 400;         // 떨어진 자리에 공이 다시 생기는 시간
const BALL_R = 0.05;           // 공 반지름 (화면 짧은 변 대비)
const GRAB_MARGIN = 2.2;       // 공 반지름 × 이 배수 안에서 주먹 쥐면 잡힘
const GRACE_MS = 300;          // 주먹 쥔 직후 이 시간 안에 공이 범위에 들어와도 잡힘
const LOST_MS = 300;           // 손 인식이 이 시간 이하로 끊기면 같은 손으로 이어서 처리
const FIST_CLOSE = 1.5;        // 손가락 접힘 점수 < 이 값 → 주먹
const FIST_OPEN = 1.7;         // 점수 > 이 값 → 다시 펴짐 (히스테리시스)

const $ = (s) => document.querySelector(s);
const video = $('#video');
const canvas = $('#canvas');
const ctx = canvas.getContext('2d');
const ui = {
  hud: $('#hud'), count: $('#hud-count'), hit: $('#hud-hit'), miss: $('#hud-miss'), last: $('#hud-last'),
  intro: $('#intro'), result: $('#result'), start: $('#btn-start'), retry: $('#btn-retry'),
  status: $('#status'), statusText: $('#status-text'), statusRetry: $('#status-retry'),
};
const mouseMode = new URLSearchParams(location.search).has('mouse');
$('#intro-total').textContent = TOTAL;

// ---------- 화면 ----------
let W = 0, H = 0;
function resize() {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  W = window.innerWidth;
  H = window.innerHeight;
  canvas.width = Math.round(W * dpr);
  canvas.height = Math.round(H * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
}
window.addEventListener('resize', resize);
resize();

// 정규화 랜드마크(0~1) → 화면 좌표. object-fit: cover 보정 + 거울 반전
function toScreen(p) {
  const vw = video.videoWidth || W, vh = video.videoHeight || H;
  const s = Math.max(W / vw, H / vh);
  const ox = (W - vw * s) / 2, oy = (H - vh * s) / 2;
  return { x: W - (p.x * vw * s + ox), y: p.y * vh * s + oy };
}

// ---------- 손 상태 ----------
const hand = { visible: false, x: 0, y: 0, fist: false, fistAt: -Infinity, lostAt: -Infinity, points: null };

// 네 손가락의 (끝–손목 거리) / (MCP–손목 거리) 평균. 펴면 ~1.8, 주먹이면 ~1 이하
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
function curlScore(world) {
  const w = world[0];
  let s = 0;
  for (const [tip, mcp] of [[8, 5], [12, 9], [16, 13], [20, 17]]) s += dist(world[tip], w) / dist(world[mcp], w);
  return s / 4;
}

function onHandResult(m) {
  if (!m.landmarks) {
    if (hand.visible) hand.lostAt = m.ts;
    hand.visible = false;
    hand.points = null;
    return;
  }
  const pts = m.landmarks.map(toScreen);
  // 손바닥 중심 = 손목 + 네 MCP 평균
  const ids = [0, 5, 9, 13, 17];
  const cx = ids.reduce((a, i) => a + pts[i].x, 0) / ids.length;
  const cy = ids.reduce((a, i) => a + pts[i].y, 0) / ids.length;
  const score = curlScore(m.world);

  if (!hand.visible && m.ts - hand.lostAt > LOST_MS) {
    // 새로 나타난 손: 이미 쥔 상태로 들어와도 "쥐는 순간"으로 치지 않음
    hand.fist = score < FIST_CLOSE;
    hand.fistAt = -Infinity;
    hand.x = cx; hand.y = cy;
  } else {
    hand.x += (cx - hand.x) * 0.6;
    hand.y += (cy - hand.y) * 0.6;
    if (!hand.fist && score < FIST_CLOSE) {
      hand.fist = true;
      hand.fistAt = m.ts;
      tryGrab(m.ts); // 펴진 손 → 주먹 전환 순간 (+GRACE_MS 동안) 판정
    } else if (hand.fist && score > FIST_OPEN) {
      hand.fist = false;
    }
  }
  hand.visible = true;
  hand.points = pts;
}

// ---------- 게임 ----------
let state = 'intro'; // intro | countdown | playing | result
let countdownEnd = 0;
let slots = [];      // 위에 매달린 공: { hue, readyAt } (readyAt 이후에 보임)
let balls = [];      // 떨어지는 공들: { slot, spawn, r, hue }
let spawned = 0;
let nextSpawnAt = 0;
let times = [];
let misses = 0;
let effects = [];    // { x, y, text, color, born }
let endAt = 0;

const rand = (a, b) => a + Math.random() * (b - a);
const ballR = () => Math.min(W, H) * BALL_R;
const slotX = (i) => (W * (i + 0.5)) / SLOTS;
const hangY = () => 80 + ballR();
// 중력처럼 점점 빨라지게: 매달린 위치 → 화면 아래(+r)까지 FALL_MS
function ballY(b, t) {
  const k = Math.max(0, (t - b.spawn) / FALL_MS);
  return hangY() + k * k * (H + b.r - hangY());
}

function startGame() {
  spawned = 0; times = []; misses = 0; effects = []; balls = []; endAt = 0;
  slots = Array.from({ length: SLOTS }, (_, i) => ({ hue: (i * 360) / SLOTS + 20, readyAt: 0 }));
  state = 'countdown';
  countdownEnd = performance.now() + 3000;
  nextSpawnAt = countdownEnd + rand(GAP_MIN, GAP_MAX);
  ui.intro.hidden = true;
  ui.result.hidden = true;
  ui.hud.hidden = false;
  updateHud();
}

function dropBall(t) {
  const ready = slots.map((s, i) => i).filter((i) => t >= slots[i].readyAt);
  if (!ready.length || balls.length >= MAX_FALLING) { nextSpawnAt = t + 150; return; }
  const slot = ready[Math.floor(Math.random() * ready.length)];
  balls.push({ slot, spawn: t, r: ballR(), hue: slots[slot].hue });
  slots[slot].readyAt = Infinity; // 떨어지는 동안 자리 비움
  spawned++;
  nextSpawnAt = t + (Math.random() < BURST_CHANCE ? rand(...BURST_GAP) : rand(GAP_MIN, GAP_MAX));
  updateHud();
}

function resolveBall(b, t) {
  slots[b.slot].readyAt = t + REFILL_MS;
  balls = balls.filter((x) => x !== b);
  if (spawned >= TOTAL && !balls.length) endAt = t + 700;
  updateHud();
}

// 범위 안의 공 중 가장 가까운 하나를 잡음 (주먹 한 번 = 공 하나)
function tryGrab(t) {
  if (state !== 'playing') return;
  let best = null, bestD = Infinity;
  for (const b of balls) {
    if (t < b.spawn || t - b.spawn >= FALL_MS) continue;
    const d = Math.hypot(hand.x - slotX(b.slot), hand.y - ballY(b, t));
    if (d <= b.r * GRAB_MARGIN && d < bestD) { best = b; bestD = d; }
  }
  if (!best) return;
  const rt = Math.round(t - best.spawn);
  times.push(rt);
  effects.push({ x: slotX(best.slot), y: ballY(best, t), text: `${rt} ms`, color: '#3ddc84', born: performance.now() });
  ui.last.textContent = `${rt}ms`;
  hand.fistAt = -Infinity; // 같은 주먹으로 두 번째 공은 안 잡힘
  resolveBall(best, t);
}

function updateHud() {
  ui.count.textContent = `${spawned}/${TOTAL}`;
  ui.hit.textContent = times.length;
  ui.miss.textContent = misses;
  if (!times.length) ui.last.textContent = '-';
}

function showResult() {
  state = 'result';
  ui.hud.hidden = true;
  const avg = times.length ? Math.round(times.reduce((a, b) => a + b, 0) / times.length) : null;
  $('#r-avg').textContent = avg === null ? '-' : `${avg} ms`;
  $('#r-best').textContent = times.length ? `${Math.min(...times)} ms` : '-';
  $('#r-hit').textContent = `${times.length}개`;
  $('#r-miss').textContent = `${misses}개`;
  ui.result.hidden = false;
}

function update(t) {
  if (state === 'countdown' && t >= countdownEnd) state = 'playing';
  if (state !== 'playing') return;

  // 주먹 쥔 직후 잠깐은 공이 손으로 들어와도 잡힘 (느슨한 판정)
  if (balls.length && hand.fist && t - hand.fistAt <= GRACE_MS) tryGrab(t);
  for (const b of [...balls]) {
    if (t - b.spawn >= FALL_MS) { // 화면 아래로 완전히 빠짐
      misses++;
      effects.push({ x: slotX(b.slot), y: H - 40, text: 'MISS', color: '#ff5a5f', born: t });
      resolveBall(b, t);
    }
  }
  if (spawned < TOTAL && t >= nextSpawnAt) dropBall(t);
  if (endAt && t >= endAt) showResult();
}

// ---------- 그리기 ----------
function drawSkeleton() {
  if (!hand.points || !tracker?.connections.length) return;
  ctx.strokeStyle = 'rgba(255,255,255,0.35)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  for (const [a, b] of tracker.connections) {
    ctx.moveTo(hand.points[a].x, hand.points[a].y);
    ctx.lineTo(hand.points[b].x, hand.points[b].y);
  }
  ctx.stroke();
}

function drawOrb(x, y, r, hue, alpha = 1) {
  const g = ctx.createRadialGradient(x - r * 0.35, y - r * 0.35, r * 0.1, x, y, r);
  g.addColorStop(0, `hsl(${hue} 100% 80%)`);
  g.addColorStop(1, `hsl(${hue} 85% 48%)`);
  ctx.globalAlpha = alpha;
  ctx.fillStyle = g;
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.fill();
  ctx.globalAlpha = 1;
}

function drawBalls(t) {
  if (state !== 'countdown' && state !== 'playing') return;
  const r = ballR(), hy = hangY();
  // 매달린 공들: 줄 + 공 (다시 생길 때는 서서히 나타남)
  slots.forEach((s, i) => {
    const x = slotX(i);
    ctx.strokeStyle = 'rgba(255,255,255,0.35)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, hy - r);
    ctx.stroke();
    if (t >= s.readyAt) drawOrb(x, hy, r, s.hue);
    else if (s.readyAt - t < REFILL_MS) drawOrb(x, hy, r, s.hue, 1 - (s.readyAt - t) / REFILL_MS);
  });
  for (const b of balls) {
    const x = slotX(b.slot), y = ballY(b, t);
    drawOrb(x, y, b.r, b.hue);
    // 잡을 수 있는 범위 표시
    ctx.strokeStyle = 'rgba(255,255,255,0.3)';
    ctx.setLineDash([6, 6]);
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(x, y, b.r * GRAB_MARGIN, 0, Math.PI * 2);
    ctx.stroke();
    ctx.setLineDash([]);
  }
}

function drawCursor() {
  if (!hand.visible) return;
  const r = Math.min(W, H) * 0.045;
  const now = performance.now();
  const inRange = balls.some((b) => Math.hypot(hand.x - slotX(b.slot), hand.y - ballY(b, now)) <= b.r * GRAB_MARGIN);
  ctx.lineWidth = 4;
  ctx.strokeStyle = inRange ? '#ffcc33' : '#ffffff';
  ctx.fillStyle = hand.fist ? 'rgba(255,204,51,0.85)' : 'rgba(255,255,255,0.12)';
  ctx.beginPath();
  ctx.arc(hand.x, hand.y, r, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();
  ctx.font = `${Math.round(r * 1.1)}px sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#fff';
  ctx.fillText(hand.fist ? '✊' : '✋', hand.x, hand.y + 2);
}

function drawEffects(t) {
  effects = effects.filter((e) => t - e.born < 900);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = 'bold 30px -apple-system, sans-serif';
  for (const e of effects) {
    const k = (t - e.born) / 900;
    ctx.globalAlpha = 1 - k;
    ctx.fillStyle = e.color;
    ctx.fillText(e.text, e.x, e.y - k * 50);
  }
  ctx.globalAlpha = 1;
}

function drawCountdown(t) {
  if (state !== 'countdown') return;
  const n = Math.ceil((countdownEnd - t) / 1000);
  ctx.fillStyle = '#fff';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = `bold ${Math.round(Math.min(W, H) * 0.25)}px -apple-system, sans-serif`;
  ctx.fillText(String(n), W / 2, H / 2);
  ctx.font = '18px -apple-system, sans-serif';
  ctx.fillText('손을 펴고 준비하세요 ✋', W / 2, H / 2 + Math.min(W, H) * 0.18);
}

function frame() {
  const t = performance.now();
  update(t);
  ctx.clearRect(0, 0, W, H);
  drawSkeleton();
  drawBalls(t);
  drawEffects(t);
  drawCountdown(t);
  drawCursor();
  if (state === 'intro') {
    const ok = mouseMode || tracker?.ready;
    ui.start.disabled = !ok;
    ui.start.textContent = ok ? '시작' : '준비 중…';
  }
  requestAnimationFrame(frame);
}

// ---------- 상태 표시 ----------
function setStatus(text, kind, retry) {
  ui.status.dataset.kind = kind;
  ui.statusText.textContent = text;
  ui.statusRetry.hidden = !retry;
  ui.statusRetry.onclick = retry || null;
}

// ---------- 시작 ----------
let tracker = null;
if (mouseMode) {
  setStatus('마우스 테스트 모드 · 클릭 = 주먹', 'ok');
  canvas.addEventListener('pointermove', (e) => { hand.visible = true; hand.x = e.clientX; hand.y = e.clientY; });
  canvas.addEventListener('pointerdown', () => { hand.fist = true; hand.fistAt = performance.now(); tryGrab(hand.fistAt); });
  canvas.addEventListener('pointerup', () => { hand.fist = false; });
  // 테스트용: 떨어지는 공의 현재 화면 위치
  window.__balls = () => balls.map((b) => ({ x: slotX(b.slot), y: ballY(b, performance.now()), r: b.r, spawn: b.spawn }));
} else {
  tracker = new HandTracker(video, { onResult: onHandResult, onStatus: setStatus });
  tracker.start();
}

ui.start.addEventListener('click', startGame);
ui.retry.addEventListener('click', startGame);
requestAnimationFrame(frame);
