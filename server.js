/**
 * 멀티플레이 권한 서버: 지렁이 시뮬, 먹이, PvP, 사체→먹이
 * 실행: node server.js  (빌드 후 dist 서빙 또는 개발 시 Vite와 병행)
 */
import express from "express";
import { createServer } from "http";
import { Server } from "socket.io";
const PORT = Number(process.env.PORT) || 3001;
const TICK_HZ = 40;
const DT = 1 / TICK_HZ;

/** 움직이는 황금 먹이 밸런스 (속도·점수) */
const PREY_SPEED = 210;
const PREY_SCORE = 500;
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || "";
const LOG_ALL_SOCKET_EVENTS = process.env.LOG_ALL_SOCKET_EVENTS === "1";
const SOCKET_MAX_HTTP_BUFFER_SIZE = 100 * 1024;
const RATE_LIMIT_WINDOW_MS = 1000;
const INPUT_RATE_LIMIT_PER_WINDOW = 240;
const ADMIN_RATE_LIMIT_PER_WINDOW = 20;

/** 서버·봇 튜닝 (한곳에서 조절) */
const GameConfig = {
  MAP_W: 22000,
  MAP_H: 22000,
  MARGIN: 100,

  /** 시작 시 생성할 AI 봇 수 (min~max 사이 정수). 동일하면 고정 개수 */
  BOT_COUNT_MIN: 7,
  BOT_COUNT_MAX: 7,

  /** 봇 이동 속도 = BASE_SPEED × 이 값 */
  BOT_SPEED: 0.92,

  /** 봇 회전 민감도 = TURN_SMOOTH × 이 값 (클수록 빨리 목표 방향으로) */
  BOT_TURN_SPEED: 1.15,

  /** 먹이 추적: 이 거리 안의 가장 가까운 먹이만 목표 (px). 너무 크면 비효율) */
  BOT_FOOD_SEARCH_RADIUS: 5200,

  /** 벽까지 이 거리(px) 이하이면 맵 중심 쪽으로 크게 회피 */
  BOT_EDGE_AVOID_DIST: 720,

  /** 먹이가 없을 때 매 틱 방황 각도 변화(라디안) */
  BOT_WANDER_JITTER: 0.14,

  /** 봇 사망 후 재스폰 지연 (ms) */
  BOT_RESPAWN_MS: 2800,

  /** 실시간 조절 시 봇 상한 (성능) */
  BOT_MAX_COUNT: 50,
};

const MAP_W = GameConfig.MAP_W;
const MAP_H = GameConfig.MAP_H;
const HX = MAP_W / 2;
const HY = MAP_H / 2;
const MARGIN = GameConfig.MARGIN;

/** 몸 마디 샘플 간격(px). state·렌더·PvP 피격 판정 모두 동일 (gameConfig.SEGMENT_SPACING 과 맞출 것) */
const SEG_SPACING = 9;
const BASE_SPEED = 5.15 * 60;
const BOOST_MULT = 1.72;
const TURN_SMOOTH = 0.14;
const MOUSE_DEADZONE = 48;
const INITIAL_SEGMENTS = 14;
const SCORE_PER_GROW = 45;
const HEAD_R = 11;
const BODY_R = 9;
const WIDTH_SCORE_DIV = 700;
const MAX_WIDTH_BONUS = 0.28;

/**
 * PvP 히트박스 전체 배율.
 * 0.5 이하면 매우 관대한 판정(상대 몸통을 깊게 파고들어도 코어에 닿아야 사망).
 * 필요 시 0.45 / 0.5 등으로 미세 조정.
 */
const HITBOX_RATIO = 0.4; // 0.5 이하면 매우 관대한 판정

/**
 * true면 매 틱 PvP [Collision] 로그(다량). COLLISION_DEBUG=1 또는 PVP_COLLISION_DEBUG=1
 */
const COLLISION_DEBUG =
  process.env.COLLISION_DEBUG === "1" ||
  process.env.PVP_COLLISION_DEBUG === "1";

function isFiniteNumber(v) {
  return typeof v === "number" && Number.isFinite(v);
}

function clamp(n, lo, hi) {
  return Math.max(lo, Math.min(hi, n));
}

function sanitizeTargetCoord(n, halfExtent) {
  return clamp(n, -halfExtent, halfExtent);
}

function isAdminAuthorized(socket, data) {
  if (!ADMIN_TOKEN) return true;
  const token = data && typeof data.adminToken === "string" ? data.adminToken : "";
  if (token === ADMIN_TOKEN) return true;
  console.warn(`[admin] unauthorized socket=${socket.id.slice(0, 10)}`);
  return false;
}

const MAX_FOOD = 1500;
const MIN_FOOD = 900;
const FOOD_RESP_INT = 0.14;
const FOOD_RESP_BATCH = 36;

const BOOST_COST = 24;
const BOOST_RATIO = 0.6;
const BOOST_DROP_INT = 0.11;
const BOOST_DROP_DIST = 22;
const BOOST_TAIL_OFF = 20;
const MIN_BOOST_SCORE = 30;
const MIN_BOOST_SEG = 14;
const TRAIL_R_MIN = 3.2;
const TRAIL_R_JIT = 1.5;

const CORPSE_SPACING = 14;
const CORPSE_VALUE_MIN = 2;
const CORPSE_VALUE_MAX = 5;

/** 점수 임계 도달 시 증강 선택 (인간 플레이어만) */
const AUGMENT_THRESHOLDS = [500, 1500, 3000];

const AUGMENT_POOL = [
  {
    id: "turbo_engine",
    tier: "silver",
    name: "터보 엔진",
    description: "기본 이동 속도 20% 증가",
  },
  {
    id: "strong_magnet",
    tier: "silver",
    name: "강력한 자석",
    description: "먹이 흡입 판정 범위 50% 증가",
  },
  {
    id: "growth_spurt",
    tier: "gold",
    name: "성장 촉진",
    description: "먹이 섭취 시 점수 획득 1.5배",
  },
  {
    id: "ethereal_boost",
    tier: "gold",
    name: "유령화",
    description:
      "부스트를 켜는 순간 2초간 다른 지렁이 몸통을 통과 (재사용 대기 10초)",
  },
];

function initAugmentFields(p) {
  p.augmentIds = [];
  p.speedMult = 1;
  p.magnetMult = 1;
  p.foodScoreMult = 1;
  p.hasEthereal = false;
  p.choosingAugment = false;
  p.pendingAugmentIds = null;
  p.augmentStage = 0;
  p.ghostUntil = 0;
  p.ghostCdUntil = 0;
  p.boostWasOn = false;
}

function shuffleInPlace(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function pickRandomAugments(count, p) {
  let pool = AUGMENT_POOL.filter((a) => !p.augmentIds.includes(a.id));
  if (pool.length === 0) pool = [...AUGMENT_POOL];
  shuffleInPlace(pool);
  return pool.slice(0, Math.min(count, pool.length));
}

function applyAugment(p, augmentId) {
  if (!p.augmentIds) p.augmentIds = [];
  p.augmentIds.push(augmentId);
  switch (augmentId) {
    case "turbo_engine":
      p.speedMult = (p.speedMult || 1) * 1.2;
      break;
    case "strong_magnet":
      p.magnetMult = (p.magnetMult || 1) * 1.5;
      break;
    case "growth_spurt":
      p.foodScoreMult = (p.foodScoreMult || 1) * 1.5;
      break;
    case "ethereal_boost":
      p.hasEthereal = true;
      break;
    default:
      break;
  }
}

function maybeOfferAugment(p) {
  if (p.isBot || !p.alive || p.choosingAugment) return;
  const thrList = AUGMENT_THRESHOLDS;
  if (p.augmentStage >= thrList.length) return;
  const need = thrList[p.augmentStage];
  if (Math.floor(p.score) < need) return;
  const choices = pickRandomAugments(3, p);
  if (choices.length === 0) {
    p.augmentStage++;
    return;
  }
  p.choosingAugment = true;
  p.pendingAugmentIds = choices.map((c) => c.id);
  const sock = ioRef?.sockets?.sockets?.get(p.id);
  sock?.emit("show_augments", {
    threshold: need,
    choices: choices.map((c) => ({
      id: c.id,
      tier: c.tier,
      name: c.name,
      description: c.description,
    })),
  });
}

function dist(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/** drawSnakePlayer: isHead ? headR : bodyR — 피격자 i번째 원 반지름 */
function pvpVictimDiskRadius(o, meshIndex) {
  return meshIndex === 0 ? headR(o.score) : bodyR(o.score);
}

/** 점 p 와 선분 ab 사이 최소거리(최근접 t 포함, 0~1) */
function pointSegmentDistanceWithT(p, a, b) {
  const abx = b.x - a.x;
  const aby = b.y - a.y;
  const apx = p.x - a.x;
  const apy = p.y - a.y;
  const ab2 = abx * abx + aby * aby;
  if (ab2 <= 1e-8) {
    return { distance: Math.hypot(apx, apy), t: 0 };
  }
  let t = (apx * abx + apy * aby) / ab2;
  t = Math.max(0, Math.min(1, t));
  const qx = a.x + abx * t;
  const qy = a.y + aby * t;
  return { distance: Math.hypot(p.x - qx, p.y - qy), t };
}

/** 머리-머리 충돌은 정면(head-on)일 때만 명확히 성립 */
function isHeadOnCollision(attacker, victim, attackerHead, victimHead) {
  const ax = Math.cos(attacker.angle);
  const ay = Math.sin(attacker.angle);
  const bx = Math.cos(victim.angle);
  const by = Math.sin(victim.angle);
  const dotFacing = ax * bx + ay * by;
  if (dotFacing > -0.35) return false;
  const dx = victimHead.x - attackerHead.x;
  const dy = victimHead.y - attackerHead.y;
  const len = Math.hypot(dx, dy);
  if (len <= 1e-6) return true;
  const nx = dx / len;
  const ny = dy / len;
  const aToward = ax * nx + ay * ny;
  const bToward = bx * -nx + by * -ny;
  return aToward > 0.25 && bToward > 0.25;
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function widthScale(score) {
  return 1 + Math.min(score / WIDTH_SCORE_DIV, MAX_WIDTH_BONUS);
}

function headR(score) {
  return HEAD_R * widthScale(score);
}

function bodyR(score) {
  return BODY_R * widthScale(score);
}

function pointAlongPath(path, distFromHead) {
  if (!path.length) return { x: 0, y: 0 };
  if (distFromHead <= 0) return { ...path[0] };
  let rem = distFromHead;
  for (let i = 0; i < path.length - 1; i++) {
    const a = path[i];
    const b = path[i + 1];
    const len = dist(a, b);
    if (len < 1e-6) continue;
    if (rem <= len) {
      const t = rem / len;
      return { x: lerp(a.x, b.x, t), y: lerp(a.y, b.y, t) };
    }
    rem -= len;
  }
  return { ...path[path.length - 1] };
}

/**
 * 마디 중심 좌표(서버 내부 전용). 네트워크에는 머리·length 만 송신, 클라이언트가 꼬리 시뮬.
 * 길이 = segmentCount (점수·부스트로 syncSegments 시 변함). PvP는 여기에만 원판을 씌움.
 */
function bodySegments(p) {
  const out = [];
  for (let i = 0; i < p.segmentCount; i++) {
    out.push(pointAlongPath(p.path, i * SEG_SPACING));
  }
  return out;
}

function pvpShortLabel(pl) {
  const n = pl.name || String(pl.id);
  return n.length > 18 ? `${n.slice(0, 16)}…` : n;
}

function splitIntPool(totalInt, n) {
  if (n <= 0) return [];
  const base = Math.floor(totalInt / n);
  let rem = totalInt - base * n;
  const o = [];
  for (let i = 0; i < n; i++) {
    o.push(base + (rem > 0 ? 1 : 0));
    if (rem > 0) rem--;
  }
  return o;
}

let nextFoodId = 1;
function makeFood(x, y, extra = {}) {
  return {
    id: nextFoodId++,
    x,
    y,
    r: 4 + Math.random() * 5,
    hue: Math.random() * 360,
    sat: 70 + Math.random() * 28,
    light: 52 + Math.random() * 18,
    ...extra,
  };
}

function randomFoodInMap() {
  const hw = HX - MARGIN;
  const hh = HY - MARGIN;
  return makeFood((Math.random() * 2 - 1) * hw, (Math.random() * 2 - 1) * hh);
}

function stratifiedFoods(count) {
  const arr = [];
  const hw = HX - MARGIN;
  const hh = HY - MARGIN;
  const w = hw * 2;
  const h = hh * 2;
  const aspect = w / h;
  let cols = Math.max(1, Math.round(Math.sqrt(count * aspect)));
  let rows = Math.max(1, Math.ceil(count / cols));
  const cw = w / cols;
  const ch = h / rows;
  let placed = 0;
  for (let row = 0; row < rows && placed < count; row++) {
    for (let col = 0; col < cols && placed < count; col++) {
      const x = -hw + (col + 0.5) * cw + (Math.random() - 0.5) * 0.85 * cw;
      const y = -hh + (row + 0.5) * ch + (Math.random() - 0.5) * 0.85 * ch;
      arr.push(makeFood(x, y));
      placed++;
    }
  }
  while (arr.length < count) arr.push(randomFoodInMap());
  return arr;
}

/** 황금 먹이: 맵 밖 여유·리스폰·부드러운 방향 전환 */
const PREY_RADIUS = 19;
const PREY_RESPAWN_MS = 9000;
const PREY_WANDER_SMOOTH = 0.11;
const PREY_NOISE_STEP = 0.42;
const PREY_NOISE_CLAMP = 1.15;
const PREY_EDGE_MARGIN = 140;
const PREY_EDGE_FULL_STEER_DIST = 520;
const PREY_EDGE_STEER_GAIN = 0.14;

let nextMovingPreySerial = 1;

class MovingPrey {
  /**
   * @param {object} [opts]
   * @param {'random' | 'at'} [opts.mode]
   * @param {number} [opts.x]
   * @param {number} [opts.y]
   * @param {number} [opts.angle]
   */
  constructor(opts = { mode: "random" }) {
    this.id = `mp_${nextMovingPreySerial++}`;
    this.x = 0;
    this.y = 0;
    this.angle = 0;
    this.speed = PREY_SPEED;
    this.radius = PREY_RADIUS;
    this.scoreValue = PREY_SCORE;
    this.active = true;
    this.respawnAt = 0;
    /** @type {number} 라디안/틱에 가까운 부드러운 조향 누적 (Perlin 느낌) */
    this._steerSmoothed = 0;
    this._noiseTarget = 0;
    if (opts.mode === "at" && isFiniteNumber(opts.x) && isFiniteNumber(opts.y)) {
      this.x = opts.x;
      this.y = opts.y;
      this.angle =
        typeof opts.angle === "number" && Number.isFinite(opts.angle)
          ? opts.angle
          : Math.random() * Math.PI * 2;
    } else {
      this._placeRandomInMap();
      this.angle = Math.random() * Math.PI * 2;
    }
  }

  _placeRandomInMap() {
    const hw = HX - MARGIN - PREY_EDGE_MARGIN - this.radius;
    const hh = HY - MARGIN - PREY_EDGE_MARGIN - this.radius;
    this.x = (Math.random() * 2 - 1) * hw;
    this.y = (Math.random() * 2 - 1) * hh;
  }

  serialize() {
    return {
      id: this.id,
      x: this.x,
      y: this.y,
      angle: this.angle,
      speed: this.speed,
      radius: this.radius,
      scoreValue: this.scoreValue,
      active: this.active,
    };
  }

  /**
   * 매 틱: 부드러운 랜덤 조향 + 경계에서 중앙 쪽으로 자연스럽게 회전.
   * @param {number} nowMs
   */
  tick(nowMs) {
    if (!this.active) {
      if (this.respawnAt > 0 && nowMs >= this.respawnAt) {
        this.active = true;
        this.respawnAt = 0;
        this._steerSmoothed = 0;
        this._noiseTarget = 0;
        this._placeRandomInMap();
        this.angle = Math.random() * Math.PI * 2;
      }
      return;
    }

    this._noiseTarget += (Math.random() - 0.5) * PREY_NOISE_STEP;
    this._noiseTarget = clamp(this._noiseTarget, -PREY_NOISE_CLAMP, PREY_NOISE_CLAMP);
    this._steerSmoothed = lerp(
      this._steerSmoothed,
      this._noiseTarget,
      PREY_WANDER_SMOOTH
    );

    let dAng = this._steerSmoothed * DT * 2.2;

    const margin = MARGIN + this.radius + PREY_EDGE_MARGIN;
    const distL = this.x - (-HX + margin);
    const distR = HX - margin - this.x;
    const distT = this.y - (-HY + margin);
    const distB = HY - margin - this.y;
    const minEdge = Math.min(distL, distR, distT, distB);
    if (minEdge < PREY_EDGE_FULL_STEER_DIST) {
      const toCenter = Math.atan2(-this.y, -this.x);
      let d = toCenter - this.angle;
      while (d > Math.PI) d -= Math.PI * 2;
      while (d < -Math.PI) d += Math.PI * 2;
      const urgency = 1 - minEdge / PREY_EDGE_FULL_STEER_DIST;
      dAng += clamp(d * PREY_EDGE_STEER_GAIN * urgency, -0.32, 0.32);
    }

    this.angle += dAng;
    while (this.angle > Math.PI) this.angle -= Math.PI * 2;
    while (this.angle < -Math.PI) this.angle += Math.PI * 2;

    const step = this.speed * DT;
    this.x += Math.cos(this.angle) * step;
    this.y += Math.sin(this.angle) * step;

    this.x = clamp(this.x, -HX + margin, HX - margin);
    this.y = clamp(this.y, -HY + margin, HY - margin);
  }

  consume(nowMs) {
    if (!this.active) return;
    this.active = false;
    this.respawnAt = nowMs + PREY_RESPAWN_MS;
  }
}

/** @type {MovingPrey[]} */
const movingPreys = [];

function clampMovingPreyIntoMap(mp) {
  const margin = MARGIN + mp.radius + PREY_EDGE_MARGIN;
  mp.x = clamp(mp.x, -HX + margin, HX - margin);
  mp.y = clamp(mp.y, -HY + margin, HY - margin);
}

function serializeMovingPreysList() {
  return movingPreys.map((p) => p.serialize());
}

function clearAllMovingPreys() {
  movingPreys.length = 0;
}

function broadcastMovingPreys() {
  if (ioRef) ioRef.emit("movingPreyUpdate", serializeMovingPreysList());
}

const foods = [];
const foodsById = new Map();
const players = new Map();
/** 봇 id 생성 순서 — 제거 시 가장 나중에 등록된 봇부터 pop */
const botOrder = [];
/** botOrder와 동일 배열(문서상 “bots 배열”); clear 시 length = 0 으로 비움 */
const bots = botOrder;
let displayId = 0;
/** @type {import('socket.io').Server | null} */
let ioRef = null;
let worldFoodRespAcc = 0;

let recordFoodDeltas = false;
let tickFoodRemove = [];
let tickFoodAdd = [];

function addFood(f) {
  foods.push(f);
  foodsById.set(f.id, f);
  if (recordFoodDeltas) tickFoodAdd.push(serializeFood(f));
}

function removeFoodById(id) {
  const idx = foods.findIndex((x) => x.id === id);
  if (idx >= 0) {
    foods.splice(idx, 1);
    foodsById.delete(id);
    if (recordFoodDeltas) tickFoodRemove.push(id);
  }
}

function initFoods() {
  foods.length = 0;
  foodsById.clear();
  stratifiedFoods(Math.min(1200, MAX_FOOD)).forEach(addFood);
}

function spawnCorpseFromPath(path, segmentCount) {
  const step = CORPSE_SPACING;
  for (let d = 0; d < segmentCount * SEG_SPACING; d += step) {
    const pt = pointAlongPath(path, d);
    addFood(
      makeFood(pt.x + (Math.random() - 0.5) * 6, pt.y + (Math.random() - 0.5) * 6, {
        r: 3 + Math.random() * 2,
        hue: 30 + Math.random() * 40,
        scoreValue:
          CORPSE_VALUE_MIN +
          Math.floor(Math.random() * (CORPSE_VALUE_MAX - CORPSE_VALUE_MIN + 1)),
      })
    );
  }
}

function randomSpawnXY(others) {
  const hw = HX - MARGIN * 4;
  const hh = HY - MARGIN * 4;
  for (let t = 0; t < 40; t++) {
    const x = (Math.random() * 2 - 1) * hw;
    const y = (Math.random() * 2 - 1) * hh;
    let ok = true;
    for (const o of others) {
      if (!o.alive) continue;
      if (Math.hypot(x - o.x, y - o.y) < 420) {
        ok = false;
        break;
      }
    }
    if (ok) return { x, y };
  }
  return { x: 0, y: 0 };
}

function initSnakePathAt(p, pos) {
  p.path = [];
  for (let i = 0; i < 50; i++) {
    p.path.push({ x: pos.x - i * SEG_SPACING * 0.45, y: pos.y });
  }
  p.path[0] = { x: p.x, y: p.y };
}

function createPlayer(socketId) {
  const others = [...players.values()];
  const pos = randomSpawnXY(others);
  const p = {
    id: socketId,
    isBot: false,
    name: `Worm ${++displayId}`,
    x: pos.x,
    y: pos.y,
    angle: 0,
    path: [],
    segmentCount: INITIAL_SEGMENTS,
    score: 0,
    alive: true,
    input: { tx: pos.x + 200, ty: pos.y, boost: false },
    lastInputId: 0,
    boostDropT: 0,
    boostDropD: 0,
    boostBank: 0,
    respawnAt: 0,
    invincibleUntil: 0,
    /** 직전 틱 이동 속도(px/s), 브로드캐스트용 */
    lastTickSpeed: 0,
  };
  initAugmentFields(p);
  initSnakePathAt(p, pos);
  return p;
}

function clampPosInMap(x, y) {
  const hr = headR(0);
  const m = MARGIN + hr + 50;
  return {
    x: Math.max(-HX + m, Math.min(HX - m, x)),
    y: Math.max(-HY + m, Math.min(HY - m, y)),
  };
}

/** @param {{ x: number; y: number } | null | undefined} optPos 강제 위치(개발 스폰 등) */
function createBot(botId, displayName, optPos) {
  const others = [...players.values()];
  const pos = optPos
    ? clampPosInMap(optPos.x, optPos.y)
    : randomSpawnXY(others);
  const ang = Math.random() * Math.PI * 2;
  const p = {
    id: botId,
    isBot: true,
    name: displayName,
    x: pos.x,
    y: pos.y,
    angle: ang,
    path: [],
    segmentCount: INITIAL_SEGMENTS,
    score: 0,
    alive: true,
    input: {
      tx: pos.x + Math.cos(ang) * 400,
      ty: pos.y + Math.sin(ang) * 400,
      boost: false,
    },
    lastInputId: 0,
    boostDropT: 0,
    boostDropD: 0,
    boostBank: 0,
    respawnAt: 0,
    botWanderAngle: Math.random() * Math.PI * 2,
    lastTickSpeed: 0,
  };
  initAugmentFields(p);
  initSnakePathAt(p, pos);
  return p;
}

function createDummy(dummyId, displayName, optPos) {
  const p = createBot(dummyId, displayName, optPos);
  p.isDummy = true;
  p.angle = 0;
  p.botWanderAngle = 0;
  p.segmentCount = 10;
  p.score = 0;
  p.input.boost = false;
  p.forcedHue = 0; // White/Gray 계열 고정
  initSnakePathAt(p, { x: p.x, y: p.y });
  ensurePathLengthForSegments(p);
  return p;
}

function botCountToSpawn() {
  const { BOT_COUNT_MIN: a, BOT_COUNT_MAX: b } = GameConfig;
  return a + Math.floor(Math.random() * (b - a + 1));
}

function getBotCount() {
  let n = 0;
  for (const p of players.values()) {
    if (p.isBot) n++;
  }
  return n;
}

/** 모든 클라이언트에 현재 봇 수(숫자) 브로드캐스트 */
function emitBotCountUpdate() {
  if (!ioRef) return;
  const currentCount = getBotCount();
  ioRef.emit("bot_count_update", currentCount);
}

function registerBotId(id) {
  botOrder.push(id);
}

/** 랜덤 위치에 봇 1마리 추가. 상한 초과 시 false */
function spawnOneBotRandom() {
  if (getBotCount() >= GameConfig.BOT_MAX_COUNT) return false;
  for (let attempt = 0; attempt < 16; attempt++) {
    const id = `bot_${Date.now()}_${attempt}_${Math.random().toString(36).slice(2, 9)}`;
    if (players.has(id)) continue;
    const label = `AI-${++displayId}`;
    players.set(id, createBot(id, label));
    registerBotId(id);
    return true;
  }
  return false;
}

/**
 * 가장 마지막에 등록된 봇부터 players에서 제거.
 * @returns 제거된 봇 id, 실패 시 null
 */
function removeNewestBot() {
  while (botOrder.length > 0) {
    const id = botOrder.pop();
    const pl = players.get(id);
    if (pl && pl.isBot) {
      if (pl.alive) {
        spawnCorpseFromPath(pl.path, pl.segmentCount);
      }
      players.delete(id);
      return id;
    }
  }
  /** botOrder와 불일치한 잔여 봇이 있으면 Map에서 직접 1마리 제거(틱 루프는 players만 순회) */
  for (const [id, pl] of players.entries()) {
    if (pl.isBot) {
      if (pl.alive) {
        spawnCorpseFromPath(pl.path, pl.segmentCount);
      }
      players.delete(id);
      return id;
    }
  }
  return null;
}

/**
 * 자동 봇 최소 수 보충 등(향후)이 있을 때 clear 후 재스폰을 막기 위한 플래그.
 * POST /api/dev/bots/reset 시 false로 해제.
 */
let botAutoReplenishBlocked = false;

/** 봇 순서 배열 초기화 + players에서 AI 전원 삭제(40Hz 틱은 Map 엔트리만 순회하므로 제거 즉시 제외됨) */
function clearAllBots() {
  const ids = [];
  for (const [id, pl] of players.entries()) {
    if (pl.isBot) ids.push(id);
  }
  const removed = ids.length;
  bots.length = 0;
  for (const id of ids) {
    players.delete(id);
  }
  botAutoReplenishBlocked = true;

  const afterBots = getBotCount();
  const remainingPlayers = players.size;
  console.log(
    `[clear_all_bots] 전체 봇 제거 완료 · 제거된 id ${removed}개 → 현재 봇 ${afterBots}마리`
  );
  console.log(
    `[DEBUG] 제거된 봇 수: ${removed}, 남은 플레이어 수: ${remainingPlayers}`
  );

  if (ioRef) {
    for (const id of ids) {
      ioRef.emit("remove_player", id);
    }
    clearAllMovingPreys();
    ioRef.emit("movingPreyUpdate", serializeMovingPreysList());
    ioRef.emit("state", {
      t: Date.now(),
      players: [...players.values()].map(serializePlayer),
      foodRemove: [],
      foodAdd: [],
    });
  }
  emitBotCountUpdate();
  console.log("[Server] Current Bots:", bots.length, "| players 맵 내 봇:", getBotCount());
}

function spawnBots() {
  if (botAutoReplenishBlocked) {
    console.log(
      "[bots] spawnBots 생략(botAutoReplenishBlocked) — POST /api/dev/bots/reset 시 해제"
    );
    return;
  }
  const n = botCountToSpawn();
  for (let i = 0; i < n; i++) {
    const id = `bot_${i}_${Math.random().toString(36).slice(2, 10)}`;
    if (players.has(id)) continue;
    players.set(id, createBot(id, `AI-${i + 1}`));
    registerBotId(id);
  }
  const botTotal = getBotCount();
  console.log(
    `[bots] 스폰 ${n}마리 → players 내 봇 ${botTotal}마리 (검증: ${botTotal === n ? "OK" : "불일치"})`
  );
}

function updateBotAI(p) {
  if (!p.isBot || !p.alive || p.isDummy) return;

  const wallHr = headR(p.score);
  const distLeft = p.x - (-HX + wallHr);
  const distRight = HX - wallHr - p.x;
  const distTop = p.y - (-HY + wallHr);
  const distBottom = HY - wallHr - p.y;
  const minEdge = Math.min(distLeft, distRight, distTop, distBottom);

  if (minEdge < GameConfig.BOT_EDGE_AVOID_DIST) {
    const L = Math.hypot(p.x, p.y) || 1;
    p.input.tx = p.x + (-p.x / L) * 900;
    p.input.ty = p.y + (-p.y / L) * 900;
    p.input.boost = false;
    return;
  }

  let best = null;
  let bestD = GameConfig.BOT_FOOD_SEARCH_RADIUS;
  for (const f of foods) {
    const d = dist({ x: p.x, y: p.y }, f);
    if (d < bestD) {
      bestD = d;
      best = f;
    }
  }

  if (best) {
    p.input.tx = best.x;
    p.input.ty = best.y;
    p.input.boost = false;
    return;
  }

  p.botWanderAngle += (Math.random() - 0.5) * GameConfig.BOT_WANDER_JITTER;
  p.input.tx = p.x + Math.cos(p.botWanderAngle) * 700;
  p.input.ty = p.y + Math.sin(p.botWanderAngle) * 700;
  p.input.boost = false;
}

function respawnBot(p) {
  if (!p.isBot) return;
  const aliveOthers = [...players.values()].filter(
    (o) => o.alive && o.id !== p.id
  );
  const pos = randomSpawnXY(aliveOthers);
  const ang = Math.random() * Math.PI * 2;
  p.x = pos.x;
  p.y = pos.y;
  p.angle = p.isDummy ? 0 : ang;
  p.score = 0;
  p.segmentCount = p.isDummy ? 10 : INITIAL_SEGMENTS;
  p.alive = true;
  p.respawnAt = 0;
  p.boostDropT = 0;
  p.boostDropD = 0;
  p.boostBank = 0;
  p.botWanderAngle = Math.random() * Math.PI * 2;
  p.input = {
    tx: pos.x + Math.cos(ang) * 400,
    ty: pos.y + Math.sin(ang) * 400,
    boost: false,
  };
  p.lastInputId = 0;
  initSnakePathAt(p, pos);
  ensurePathLengthForSegments(p);
}

function recordPath(p) {
  if (!p.path.length) {
    p.path.push({ x: p.x, y: p.y });
    return;
  }
  const d = dist(p.path[0], { x: p.x, y: p.y });
  if (d > 0.35) p.path.unshift({ x: p.x, y: p.y });
  else p.path[0] = { x: p.x, y: p.y };
  const maxTrail = p.segmentCount * SEG_SPACING + SEG_SPACING * 24;
  let total = 0;
  for (let i = 0; i < p.path.length - 1; i++) {
    total += dist(p.path[i], p.path[i + 1]);
  }
  while (total > maxTrail && p.path.length > 3) {
    p.path.pop();
    total = 0;
    for (let i = 0; i < p.path.length - 1; i++) {
      total += dist(p.path[i], p.path[i + 1]);
    }
  }
}

function syncSegments(p) {
  p.segmentCount = Math.max(
    INITIAL_SEGMENTS,
    INITIAL_SEGMENTS + Math.floor(p.score / SCORE_PER_GROW)
  );
}

/** 관리자 텔레포트 등: 인간 플레이어 일시 무적 (PvP·벽 판정에서 사용) */
function isInvincibleHuman(p) {
  return !p.isBot && Date.now() < (p.invincibleUntil || 0);
}

/** 점수 급증 후 꼬리 경로가 짧으면 몸이 한 점에 몰리므로 꼬리 방향으로 path를 연장 */
function ensurePathLengthForSegments(p) {
  if (!p.path.length) {
    p.path.push({ x: p.x, y: p.y });
    return;
  }
  p.path[0] = { x: p.x, y: p.y };
  const needLen = p.segmentCount * SEG_SPACING + SEG_SPACING * 28;
  let total = 0;
  for (let i = 0; i < p.path.length - 1; i++) {
    total += dist(p.path[i], p.path[i + 1]);
  }
  let guard = 0;
  while (total < needLen && guard++ < 600) {
    const tail = p.path[p.path.length - 1];
    const prev = p.path[p.path.length - 2];
    let bx;
    let by;
    if (prev) {
      const dx = tail.x - prev.x;
      const dy = tail.y - prev.y;
      const L = Math.hypot(dx, dy);
      if (L > 1e-6) {
        bx = dx / L;
        by = dy / L;
      } else {
        bx = -Math.cos(p.angle);
        by = -Math.sin(p.angle);
      }
    } else {
      bx = -Math.cos(p.angle);
      by = -Math.sin(p.angle);
    }
    const nx = tail.x + bx * SEG_SPACING;
    const ny = tail.y + by * SEG_SPACING;
    p.path.push({ x: nx, y: ny });
    total += SEG_SPACING;
  }
}

/** 이동·경로·벽·먹이 (전 플레이어 동일 틱에서 먼저 전부 실행 → 그다음 PvP) */
function tickPlayerPhysics(p) {
  if (!p.alive) return;
  if (p.isDummy) return;

  if (p.choosingAugment && !p.isBot) {
    return;
  }

  const { tx, ty, boost: wantBoost } = p.input;

  const boostPrev = p.boostWasOn;
  if (!p.isBot && p.hasEthereal && wantBoost && !boostPrev) {
    const now = Date.now();
    if (now >= (p.ghostCdUntil || 0)) {
      p.ghostUntil = now + 2000;
      p.ghostCdUntil = now + 12000;
    }
  }
  if (!p.isBot) {
    p.boostWasOn = !!wantBoost;
  }
  const dx = tx - p.x;
  const dy = ty - p.y;
  const len = Math.hypot(dx, dy);
  if (len >= MOUSE_DEADZONE) {
    const target = Math.atan2(dy, dx);
    let d = target - p.angle;
    while (d > Math.PI) d -= Math.PI * 2;
    while (d < -Math.PI) d += Math.PI * 2;
    const turnK = p.isBot
      ? TURN_SMOOTH * GameConfig.BOT_TURN_SPEED
      : TURN_SMOOTH;
    p.angle += d * turnK * DT * 60;
  }

  const canBoost =
    !p.isBot &&
    wantBoost &&
    p.score > MIN_BOOST_SCORE &&
    p.segmentCount >= MIN_BOOST_SEG;
  let speed =
    BASE_SPEED *
    (p.isBot ? GameConfig.BOT_SPEED : 1) *
    (p.isBot ? 1 : p.speedMult || 1);
  if (canBoost) {
    speed *= BOOST_MULT;
    const cost = BOOST_COST * DT;
    p.score = Math.max(0, p.score - cost);
    syncSegments(p);
    p.boostBank += cost * BOOST_RATIO;
    p.boostDropT += DT;
    p.boostDropD += speed * DT;
    let spawns = 0;
    while (
      p.score > MIN_BOOST_SCORE &&
      (p.boostDropT >= BOOST_DROP_INT || p.boostDropD >= BOOST_DROP_DIST)
    ) {
      const tDue = p.boostDropT >= BOOST_DROP_INT;
      const dDue = p.boostDropD >= BOOST_DROP_DIST;
      if (!tDue && !dDue) break;
      spawns++;
      if (tDue) p.boostDropT -= BOOST_DROP_INT;
      if (dDue) p.boostDropD -= BOOST_DROP_DIST;
    }
    if (spawns > 0) {
      const pool = p.boostBank;
      p.boostBank = 0;
      const intT = Math.floor(pool);
      p.boostBank += pool - intT;
      const parts = splitIntPool(intT, spawns);
      const segs = bodySegments(p);
      const n = segs.length;
      if (n >= 2) {
        const tail = segs[n - 1];
        const prev = segs[n - 2];
        let bx = tail.x - prev.x;
        let by = tail.y - prev.y;
        const bl = Math.hypot(bx, by);
        if (bl > 1e-6) {
          bx /= bl;
          by /= bl;
        } else {
          bx = -Math.cos(p.angle);
          by = -Math.sin(p.angle);
        }
        for (const w of parts) {
          addFood(
            makeFood(
              tail.x + bx * BOOST_TAIL_OFF + (Math.random() - 0.5) * 5,
              tail.y + by * BOOST_TAIL_OFF + (Math.random() - 0.5) * 5,
              {
                r: TRAIL_R_MIN + Math.random() * TRAIL_R_JIT,
                hue: 160 + Math.random() * 80,
                sat: 85,
                light: 62,
                scoreValue: w,
              }
            )
          );
        }
      }
    }
  } else {
    p.boostDropT = 0;
    p.boostDropD = 0;
  }

  p.lastTickSpeed = speed;

  const step = speed * DT;
  p.x += Math.cos(p.angle) * step;
  p.y += Math.sin(p.angle) * step;
  recordPath(p);

  const wallHr = headR(p.score);
  const pInvinc = isInvincibleHuman(p);
  if (
    !pInvinc &&
    (p.x <= -HX + wallHr + 2 ||
      p.x >= HX - wallHr - 2 ||
      p.y <= -HY + wallHr + 2 ||
      p.y >= HY - wallHr - 2)
  ) {
    killPlayer(p, "wall", ioRef);
    return;
  }

  const headSeg = { x: p.x, y: p.y };
  for (let i = foods.length - 1; i >= 0; i--) {
    const f = foods[i];
    const d = dist(headSeg, f);
    const eatR = (wallHr + f.r + 10) * (p.magnetMult || 1);
    if (d < eatR) {
      const gain =
        f.scoreValue !== undefined
          ? Math.max(0, Math.round(f.scoreValue))
          : 8 + Math.round(f.r * 1.2);
      const mult = p.isBot ? 1 : p.foodScoreMult || 1;
      p.score += Math.max(0, Math.round(gain * mult));
      syncSegments(p);
      ensurePathLengthForSegments(p);
      removeFoodById(f.id);
    }
  }

  for (const movingPrey of movingPreys) {
    if (!movingPrey.active) continue;
    const d = dist(headSeg, { x: movingPrey.x, y: movingPrey.y });
    if (d <= movingPrey.radius + wallHr * 0.2) {
      const gain = Math.max(0, Math.round(movingPrey.scoreValue));
      const mult = p.isBot ? 1 : p.foodScoreMult || 1;
      p.score += Math.max(0, Math.round(gain * mult));
      syncSegments(p);
      ensurePathLengthForSegments(p);
      movingPrey.consume(Date.now());
    }
  }
}

function tickPlayerPvp(p) {
  if (!p.alive) return;
  if (p.choosingAugment && !p.isBot) return;

  const pInvinc = isInvincibleHuman(p);
  const ghosting = !p.isBot && Date.now() < (p.ghostUntil || 0);
  /** 접선 부동소수만 — 반지름은 렌더와 동일하므로 여기서는 가산하지 않음 */
  const PVP_DIST_EPS = 1e-3;

  if (ghosting || pInvinc) return;

  const headSeg = { x: p.x, y: p.y };
  const list = [...players.values()].filter((o) => o.alive && o.id !== p.id);
  const hhr = headR(p.score) * HITBOX_RATIO;

  for (const o of list) {
    if (isInvincibleHuman(o)) continue;
    let segs;
    try {
      segs = bodySegments(o);
    } catch (e) {
      console.warn(
        `[Collision] bodySegments failed vs ${pvpShortLabel(o)}: ${e?.message || e}`
      );
      continue;
    }
    const n = segs.length;
    if (n === 0) {
      if (COLLISION_DEBUG) {
        console.warn(
          `[Collision] ${pvpShortLabel(p)} vs ${pvpShortLabel(o)}: no samples (segmentCount/path)`
        );
      }
      continue;
    }

    if (COLLISION_DEBUG) {
      console.log(
        `[Collision] ${pvpShortLabel(p)} vs ${pvpShortLabel(o)}: ${n} disks (bodySegments)`
      );
    }

    // 마디 점-점이 아니라 선분(캡슐) 기준으로 검사해, 축소 비율에서도 빈틈을 최소화.
    for (let i = 0; i < n - 1; i++) {
      const a = segs[i];
      const b = segs[i + 1];
      if (!a || !b) continue;
      if (
        typeof a.x !== "number" ||
        typeof a.y !== "number" ||
        typeof b.x !== "number" ||
        typeof b.y !== "number"
      ) {
        continue;
      }
      const { distance: dv, t } = pointSegmentDistanceWithT(headSeg, a, b);
      const ra = pvpVictimDiskRadius(o, i) * HITBOX_RATIO;
      const rb = pvpVictimDiskRadius(o, i + 1) * HITBOX_RATIO;
      const rv = lerp(ra, rb, t);
      const threshold = hhr + rv;

      const touching = dv <= threshold + PVP_DIST_EPS;
      if (!touching) continue;

      const headSegment = i === 0;
      if (headSegment && !o.isDummy) {
        // i===0 구간에서도 실제 최근접점(t)을 사용해 head-on 여부를 판단한다.
        const victimContact = {
          x: lerp(a.x, b.x, t),
          y: lerp(a.y, b.y, t),
        };
        const headOn = isHeadOnCollision(p, o, headSeg, victimContact);
        if (!headOn) {
          if (COLLISION_DEBUG) {
            console.log(
              `[Collision] head-skim ignored (non head-on) ${pvpShortLabel(p)} vs ${pvpShortLabel(o)}`
            );
          }
          continue;
        }
      }

      let hitKind = "body";
      if (i === 0) hitKind = "head";
      else if (i + 1 === n - 1) hitKind = "tail";
      if (COLLISION_DEBUG) {
        console.log(`[Collision] segment ${i}-${i + 1} (${hitKind}) vs ${pvpShortLabel(o)}`);
      }
      killPlayer(p, "hit", ioRef, {
        distance: dv,
        threshold,
        visualRadiusSum: hhr + rv,
        segIndex: i,
        segCount: n,
        otherId: o.id,
        hitKind,
      });
      return;
    }

    // 세그먼트가 1개뿐인 극단 케이스 폴백
    if (n === 1) {
      const P = segs[0];
      if (P && typeof P.x === "number" && typeof P.y === "number") {
        const rv = pvpVictimDiskRadius(o, 0) * HITBOX_RATIO;
        const dv = dist(headSeg, P);
        const threshold = hhr + rv;
        if (dv <= threshold + PVP_DIST_EPS) {
          if (!o.isDummy) {
            const headOn = isHeadOnCollision(p, o, headSeg, P);
            if (!headOn) continue;
          }
          killPlayer(p, "hit", ioRef, {
            distance: dv,
            threshold,
            visualRadiusSum: hhr + rv,
            segIndex: 0,
            segCount: n,
            otherId: o.id,
            hitKind: "head",
          });
          return;
        }
      }
    }
  }
}

/**
 * @param {object} [pvpHit] PvP 사망 시 디버그
 * @param {number} pvpHit.distance
 * @param {number} pvpHit.threshold
 * @param {number} pvpHit.visualRadiusSum
 * @param {number} pvpHit.segIndex
 * @param {number} pvpHit.segCount
 * @param {string} pvpHit.otherId
 * @param {string} [pvpHit.hitKind] head | body | tail (어느 구간 변에 닿았는지)
 */
function killPlayer(p, reason, ioInstance, pvpHit) {
  if (!p.alive) return;
  if (reason === "hit" && pvpHit) {
    const vis =
      typeof pvpHit.visualRadiusSum === "number"
        ? pvpHit.visualRadiusSum.toFixed(2)
        : "?";
    const hk =
      pvpHit.hitKind != null ? ` kind=${pvpHit.hitKind}` : "";
    console.log(
      `[pvp death] 충돌 거리: ${pvpHit.distance.toFixed(2)}, 시각적 반지름: ${vis}, 판정 기준: ${pvpHit.threshold.toFixed(2)} · id=${String(p.id).slice(0, 10)} seg=${pvpHit.segIndex}/${pvpHit.segCount} vs=${String(pvpHit.otherId).slice(0, 10)}${hk}`
    );
  }
  p.alive = false;
  spawnCorpseFromPath(p.path, p.segmentCount);
  if (p.isBot) {
    p.respawnAt = Date.now() + GameConfig.BOT_RESPAWN_MS;
    return;
  }
  const sock = ioInstance?.sockets?.sockets?.get(p.id);
  if (sock) {
    sock.emit("youDied", {
      reason,
      score: Math.floor(p.score),
    });
  }
}

function respawnPlayer(socketId) {
  const old = players.get(socketId);
  if (!old) return;
  const np = createPlayer(socketId);
  np.name = old.name;
  players.set(socketId, np);
}

function tickWorldFood() {
  if (foods.length >= MIN_FOOD) {
    worldFoodRespAcc = Math.min(worldFoodRespAcc, FOOD_RESP_INT);
    return;
  }
  worldFoodRespAcc += DT;
  while (worldFoodRespAcc >= FOOD_RESP_INT && foods.length < MIN_FOOD) {
    worldFoodRespAcc -= FOOD_RESP_INT;
    const c = foods.length;
    const add = Math.min(FOOD_RESP_BATCH, MIN_FOOD - c, MAX_FOOD - c);
    for (let i = 0; i < add; i++) {
      addFood(randomFoodInMap());
    }
  }
  while (foods.length > MAX_FOOD) {
    const f = foods.pop();
    if (f) {
      foodsById.delete(f.id);
      if (recordFoodDeltas) tickFoodRemove.push(f.id);
    }
  }
}

function serializeFood(f) {
  return {
    id: f.id,
    x: f.x,
    y: f.y,
    r: f.r,
    hue: f.hue,
    sat: f.sat,
    light: f.light,
    scoreValue: f.scoreValue,
  };
}

/**
 * 네트워크용 플레이어 스냅샷 — 몸통 좌표 배열(segments)은 절대 넣지 않음.
 * 클라이언트는 [x,y,angle,length(+speed,메타)]만으로 머리를 맞추고,
 * 꼬리는 로컬 `positionHistory`(머리 궤적 추적)로 복원한다.
 */
function serializePlayer(p) {
  const ghosting = !p.isBot && Date.now() < (p.ghostUntil || 0);
  const isInvincible = isInvincibleHuman(p);
  const speed = Number.isFinite(p.lastTickSpeed) ? p.lastTickSpeed : 0;
  const length = p.alive ? p.segmentCount : 0;
  return {
    id: p.id,
    name: p.name,
    x: p.x,
    y: p.y,
    angle: p.angle,
    speed,
    length,
    score: Math.floor(p.score),
    alive: p.alive,
    isBot: !!p.isBot,
    hue: typeof p.forcedHue === "number" ? p.forcedHue : hueFromId(p.id),
    augmentIds: p.augmentIds ? [...p.augmentIds] : [],
    ghosting,
    isInvincible,
    lastProcessedInputId: Number.isFinite(p.lastInputId) ? p.lastInputId : 0,
  };
}

function hueFromId(id) {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
  return h % 360;
}

const app = express();
const httpServer = createServer(app);
const io = new Server(httpServer, {
  cors: { origin: true, credentials: true },
  maxHttpBufferSize: SOCKET_MAX_HTTP_BUFFER_SIZE,
});
ioRef = io;

app.use(express.static("dist"));

/** 개발용: 봇 전부 제거 후 BOT_COUNT 범위만큼 다시 스폰 */
app.post("/api/dev/bots/reset", (req, res) => {
  if (ADMIN_TOKEN) {
    const token = req.header("x-admin-token") || "";
    if (token !== ADMIN_TOKEN) {
      return res.status(403).json({ ok: false, error: "forbidden" });
    }
  }
  bots.length = 0;
  botAutoReplenishBlocked = false;
  const botIds = [...players.entries()]
    .filter(([, pl]) => pl.isBot)
    .map(([id]) => id);
  for (const id of botIds) {
    ioRef?.emit("remove_player", id);
    players.delete(id);
  }
  spawnBots();
  emitBotCountUpdate();
  res.json({ ok: true, bots: getBotCount() });
});

io.on("connection", (socket) => {
  const rateLimitState = new Map();
  function exceedsRateLimit(key, limit) {
    const now = Date.now();
    const cur = rateLimitState.get(key);
    if (!cur || now - cur.windowStart >= RATE_LIMIT_WINDOW_MS) {
      rateLimitState.set(key, { windowStart: now, count: 1 });
      return false;
    }
    cur.count++;
    if (cur.count > limit) return true;
    return false;
  }

  if (LOG_ALL_SOCKET_EVENTS) {
    socket.onAny((eventName, ...args) => {
      const safeArgs = JSON.stringify(args)?.slice(0, 600);
      console.log(`[Server Received] Event: ${eventName} payload=${safeArgs}`);
    });
  }

  const p = createPlayer(socket.id);
  players.set(socket.id, p);

  socket.on("test_ping", () => {
    console.log("[Server] test_ping 수신 → test_pong 전송", socket.id);
    socket.emit("test_pong");
  });

  socket.on("select_augment", (data) => {
    const pl = players.get(socket.id);
    if (!pl || pl.isBot || !pl.choosingAugment) return;
    const id = data && data.id;
    if (typeof id !== "string" || !pl.pendingAugmentIds?.includes(id)) return;
    applyAugment(pl, id);
    pl.choosingAugment = false;
    pl.pendingAugmentIds = null;
    pl.augmentStage++;
    socket.emit("augment_selected", { id });
    io.emit("augment_vfx", { playerId: socket.id, augmentId: id });
    io.emit("state", {
      t: Date.now(),
      players: [...players.values()].map(serializePlayer),
      foodRemove: [],
      foodAdd: [],
    });
  });

  socket.on("add_score", (data) => {
    if (exceedsRateLimit("admin", ADMIN_RATE_LIMIT_PER_WINDOW)) return;
    if (!isAdminAuthorized(socket, data)) return;
    const pl = players.get(socket.id);
    if (!pl || !pl.alive || pl.isBot) return;
    const raw = data?.amount;
    const amt =
      typeof raw === "number" && Number.isFinite(raw)
        ? Math.floor(Math.abs(raw))
        : 0;
    if (amt <= 0 || amt > 100000) return;
    pl.score += amt;
    syncSegments(pl);
    recordPath(pl);
    ensurePathLengthForSegments(pl);
    console.log(
      `[ADMIN ACTION] add_score socket=${socket.id.slice(0, 10)} amount=${amt} score=${Math.floor(pl.score)} segments=${pl.segmentCount}`
    );
    io.emit("state", {
      t: Date.now(),
      players: [...players.values()].map(serializePlayer),
      foodRemove: [],
      foodAdd: [],
    });
  });

  socket.on("teleport_to_bot", (data) => {
    if (exceedsRateLimit("admin", ADMIN_RATE_LIMIT_PER_WINDOW)) return;
    if (!isAdminAuthorized(socket, data)) return;
    const pl = players.get(socket.id);
    if (!pl || !pl.alive || pl.isBot) return;
    const botList = [...players.values()].filter((o) => o.isBot && o.alive);
    if (!botList.length) {
      console.log(
        `[ADMIN ACTION] teleport_to_bot FAILED no_alive_bots socket=${socket.id.slice(0, 10)}`
      );
      return;
    }
    const target = botList[Math.floor(Math.random() * botList.length)];
    const offsetDist = 150 + Math.random() * 50;
    const offsetAng = Math.random() * Math.PI * 2;
    const rawX = target.x + Math.cos(offsetAng) * offsetDist;
    const rawY = target.y + Math.sin(offsetAng) * offsetDist;
    const pos = clampPosInMap(rawX, rawY);
    pl.x = pos.x;
    pl.y = pos.y;
    const angTowardBot = Math.atan2(target.y - pos.y, target.x - pos.x);
    if (Math.random() < 0.5) {
      pl.angle = angTowardBot;
    } else {
      pl.angle = target.angle;
    }
    while (pl.angle > Math.PI) pl.angle -= Math.PI * 2;
    while (pl.angle < -Math.PI) pl.angle += Math.PI * 2;
    initSnakePathAt(pl, pos);
    syncSegments(pl);
    ensurePathLengthForSegments(pl);
    pl.invincibleUntil = Date.now() + 2000;
    console.log(
      `[ADMIN] Teleported to Bot (ID: ${target.id}) - Invincibility granted for 2s`
    );
    io.emit("state", {
      t: Date.now(),
      players: [...players.values()].map(serializePlayer),
      foodRemove: [],
      foodAdd: [],
    });
  });

  // 봇 제어 — connection 콜백 내부 (이름: adjust_bots / clear_all_bots)
  socket.on("adjust_bots", (data) => {
    if (exceedsRateLimit("admin", ADMIN_RATE_LIMIT_PER_WINDOW)) return;
    if (!isAdminAuthorized(socket, data)) return;
    const raw = data != null ? data.change : undefined;
    let ch;
    if (typeof raw === "number" && Number.isFinite(raw)) {
      ch = raw;
    } else {
      const n = parseInt(String(raw), 10);
      ch = Number.isFinite(n) ? n : NaN;
    }
    if (ch !== 1 && ch !== -1) {
      console.warn("[Server] adjust_bots: 무시됨 — change는 1 또는 -1 이어야 함, 받은 값:", raw);
      return;
    }
    const cur = getBotCount();
    if (ch === 1) {
      if (cur >= GameConfig.BOT_MAX_COUNT) return;
      if (!spawnOneBotRandom()) return;
    } else {
      if (cur <= 0) return;
      const removedId = removeNewestBot();
      if (!removedId) return;
      io.emit("remove_player", removedId);
    }
    emitBotCountUpdate();
    console.log(
      `[ADMIN ACTION] adjust_bots socket=${socket.id.slice(0, 10)} change=${ch} botCount=${getBotCount()}`
    );
  });

  socket.on("clear_all_bots", (data) => {
    if (exceedsRateLimit("admin", ADMIN_RATE_LIMIT_PER_WINDOW)) return;
    if (!isAdminAuthorized(socket, data)) return;
    clearAllBots();
    console.log(
      `[ADMIN ACTION] clear_all_bots socket=${socket.id.slice(0, 10)} botCount=${getBotCount()}`
    );
  });

  socket.on("spawn_moving_prey_admin", (data) => {
    if (exceedsRateLimit("admin", ADMIN_RATE_LIMIT_PER_WINDOW)) return;
    if (!isAdminAuthorized(socket, data)) return;
    const pl = players.get(socket.id);
    if (!pl || !pl.alive) return;
    const hr = headR(pl.score);
    const forward = hr + PREY_RADIUS + 52;
    const x = pl.x + Math.cos(pl.angle) * forward;
    const y = pl.y + Math.sin(pl.angle) * forward;
    const mp = new MovingPrey({
      mode: "at",
      x,
      y,
      angle: pl.angle + (Math.random() - 0.5) * 0.45,
    });
    clampMovingPreyIntoMap(mp);
    movingPreys.push(mp);
    broadcastMovingPreys();
    console.log("[ADMIN] Moving Prey spawned at player's location");
  });

  socket.on("spawn_dummy", (data) => {
    if (exceedsRateLimit("admin", ADMIN_RATE_LIMIT_PER_WINDOW)) return;
    if (!isAdminAuthorized(socket, data)) return;
    const caller = players.get(socket.id);
    let centerX = 0;
    let centerY = 0;
    if (caller && caller.alive) {
      centerX = caller.x;
      centerY = caller.y;
    }
    const r = 120 + Math.random() * 240;
    const a = Math.random() * Math.PI * 2;
    const pos = clampPosInMap(centerX + Math.cos(a) * r, centerY + Math.sin(a) * r);

    const id = `dummy_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const name = `Dummy-${Math.random().toString(36).slice(2, 5).toUpperCase()}`;
    const dummy = createDummy(id, name, pos);
    players.set(id, dummy);
    registerBotId(id);
    emitBotCountUpdate();
    console.log(`[ADMIN] Dummy spawned at (${Math.round(pos.x)}, ${Math.round(pos.y)})`);
  });

  const others = [...players.values()].filter((x) => x.id !== socket.id);
  socket.emit("welcome", {
    myId: socket.id,
    map: { width: MAP_W, height: MAP_H },
    tickHz: TICK_HZ,
    botCount: getBotCount(),
    you: serializePlayer(p),
    players: others.map(serializePlayer),
    foods: foods.map(serializeFood),
    movingPreys: serializeMovingPreysList(),
  });
  socket.emit("bot_count_update", getBotCount());

  socket.broadcast.emit("playerJoined", {
    id: p.id,
    name: p.name,
  });

  socket.on("input", (data) => {
    if (exceedsRateLimit("input", INPUT_RATE_LIMIT_PER_WINDOW)) return;
    const pl = players.get(socket.id);
    if (!pl || !pl.alive) return;
    if (data && isFiniteNumber(data.tx) && isFiniteNumber(data.ty)) {
      pl.input.tx = sanitizeTargetCoord(data.tx, HX);
      pl.input.ty = sanitizeTargetCoord(data.ty, HY);
      pl.input.boost = !!data.boost;
      if (typeof data.inputId === "number" && Number.isFinite(data.inputId)) {
        const id = Math.floor(data.inputId);
        if (id >= 0) pl.lastInputId = Math.max(pl.lastInputId || 0, id);
      }
    }
  });

  socket.on("respawn", () => {
    if (players.get(socket.id)?.alive) return;
    respawnPlayer(socket.id);
  });

  /** 개발용: 핑 측정(RTT) */
  socket.on("clientPing", (cb) => {
    if (typeof cb === "function") cb();
  });

  socket.on("disconnect", () => {
    players.delete(socket.id);
    io.emit("playerLeft", { id: socket.id });
  });
});

initFoods();
spawnBots();
movingPreys.push(new MovingPrey());

/** 월드 틱: 순회 대상은 항상 `players` Map 현재 엔트리뿐이므로 delete된 봇은 즉시 제외됨 */
setInterval(() => {
  tickFoodRemove = [];
  tickFoodAdd = [];
  recordFoodDeltas = true;

  const now = Date.now();
  for (const p of players.values()) {
    if (p.isBot && !p.alive && p.respawnAt && now >= p.respawnAt) {
      respawnBot(p);
    }
  }

  for (const p of players.values()) {
    if (p.isBot && p.alive) updateBotAI(p);
  }

  for (const mp of movingPreys) {
    mp.tick(now);
  }

  for (const p of players.values()) {
    if (p.alive) tickPlayerPhysics(p);
  }
  for (const p of players.values()) {
    if (p.alive) tickPlayerPvp(p);
  }
  for (const p of players.values()) {
    if (!p.isBot && p.alive) maybeOfferAugment(p);
  }

  tickWorldFood();

  recordFoodDeltas = false;

  io.emit("movingPreyUpdate", serializeMovingPreysList());

  io.emit("state", {
    t: Date.now(),
    players: [...players.values()].map(serializePlayer),
    foodRemove: tickFoodRemove,
    foodAdd: tickFoodAdd,
  });
}, 1000 / TICK_HZ);

const BOT_DEBUG_LOG_MS = 5000;
setInterval(() => {
  const bots = [...players.values()].filter((p) => p.isBot);
  const parts = bots.map((p) => {
    const short = p.id.length > 14 ? `${p.id.slice(0, 12)}…` : p.id;
    return `${short} (${Math.round(p.x)},${Math.round(p.y)}) a=${p.alive ? 1 : 0}`;
  });
  console.log(`[bots-debug] n=${bots.length}${parts.length ? " · " + parts.join(" | ") : ""}`);
}, BOT_DEBUG_LOG_MS);

httpServer.listen(PORT, () => {
  console.log(`[SERVER] running on http://localhost:${PORT}`);
  console.log(
    `  tick ${TICK_HZ}Hz · 초기 봇 ${GameConfig.BOT_COUNT_MIN}~${GameConfig.BOT_COUNT_MAX}마리`
  );
  console.log(`  POST /api/dev/bots/reset — 봇 재스폰`);
  console.log(
    `  [admin] 소켓: add_score, teleport_to_bot, adjust_bots, clear_all_bots, spawn_moving_prey_admin`
  );
  if (COLLISION_DEBUG) {
    console.log(
      `  [debug] COLLISION_DEBUG=1 — 매 틱 PvP [Collision] vertices/edges 로그`
    );
  }
});
