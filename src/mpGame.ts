import type { Socket } from "socket.io-client";
import { GameConfig as GC } from "./gameConfig";

export interface Vec2 {
  x: number;
  y: number;
}

export interface NetFood {
  id: number;
  x: number;
  y: number;
  r: number;
  hue: number;
  sat: number;
  light: number;
  scoreValue?: number;
}

/** 서버 MovingPrey 직렬화 (movingPreyUpdate / welcome) */
export interface NetMovingPrey {
  id: string;
  x: number;
  y: number;
  angle: number;
  speed: number;
  radius: number;
  scoreValue: number;
  active: boolean;
}

interface NetPlayer {
  id: string;
  name: string;
  x: number;
  y: number;
  angle: number;
  /** 월드 px/s (서버 직전 틱). 꼬리는 클라이언트 시뮬 */
  speed: number;
  /** 마디 개수 = 서버 segmentCount; wire에만 존재(꼬리 좌표 배열은 전송 안 함) */
  length: number;
  /** wire에 없음 — 렌더 시 `positionHistory` 샘플로만 채움 */
  segments?: Vec2[];
  score: number;
  alive: boolean;
  hue: number;
  isBot?: boolean;
  lastProcessedInputId?: number;
  augmentIds?: string[];
  ghosting?: boolean;
  isInvincible?: boolean;
}

interface PendingPredictedInput {
  id: number;
  input: { tx: number; ty: number; boost: boolean };
  steps: number;
  state: { x: number; y: number; angle: number };
  angleTrace: number[];
  turnMagnitude: number;
  headingX: number;
  headingY: number;
  sentAtMs: number;
}

interface PredictedLocalState {
  x: number;
  y: number;
  angle: number;
  path: Vec2[];
  segmentCount: number;
  score: number;
  alive: boolean;
}

interface LocalPhysicsFrame {
  head: { x: number; y: number; angle: number };
  segments: Vec2[];
}

export interface AugmentChoice {
  id: string;
  tier: string;
  name: string;
  description: string;
}

interface MinimapDot {
  wx: number;
  wy: number;
  self: boolean;
}

interface MovingPreyParticle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  life: number;
  maxLife: number;
  size: number;
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function normalizeAngleRad(a: number): number {
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
}

function lerpAngle(a: number, b: number, t: number): number {
  const d = normalizeAngleRad(b - a);
  return normalizeAngleRad(a + d * t);
}

/**
 * 멀티플레이: 서버는 플레이어당 **머리(x,y)·angle·length·speed(+메타)** 만 전송한다.
 * 꼬리는 네트워크 동기화하지 않고, 클라이언트가 **시각 머리 궤적 `positionHistory`**에 촘촘히 기록한 뒤
 * `SEGMENT_SPACING` 간격으로 과거 위치를 샘플해 마디를 둔다(서버 segments 없음).
 * 리컨실은 **예측 머리(논리 좌표)** 만 되감기·재실행하고, 화면은 `errorOffset`으로 부드럽게 맞춘다.
 */
export class MultiplayerGame {
  /**
   * 서버 TICK_HZ(40)와 동일 — 예측·리플레이 물리 스텝은 가변 dt 없이 이 값만 사용.
   */
  private static readonly SIM_FIXED_DT = 0.025;
  private static readonly PREDICTION_FIXED_DT = MultiplayerGame.SIM_FIXED_DT;
  private static readonly RECONCILED_FLASH_MS = 650;
  private static readonly MAX_PENDING_PREDICTION_SEC = 0.1;
  /** 논리 대비 화면 오차(errorOffset) 감쇠 — 매 60Hz 정규화 프레임당 약 5% */
  private static readonly ERROR_OFFSET_DECAY = 0.95;
  /** 시각 각도만 살짝 보간 */
  private static readonly LOCAL_VISUAL_ANGLE_LERP = 0.14;
  private static readonly TURNING_THRESHOLD_RAD = 0.02;
  /** 0: 길이·커브에 따른 동적 임계값만 사용(회전 중 불필요한 리와인드 감소) */
  private static readonly TURNING_RECONCILE_BONUS_PX = 0;
  private static readonly ROTATION_SMOOTH = GC.TURN_SMOOTH;

  private viewW = 0;
  private viewH = 0;
  private cam = { x: 0, y: 0 };
  private myId = "";
  private mapW: number = GC.MAP_WIDTH;
  private mapH: number = GC.MAP_HEIGHT;
  private foods = new Map<number, NetFood>();
  private movingPreyList: NetMovingPrey[] = [];
  private movingPreyVisualById = new Map<
    string,
    { x: number; y: number; angle: number; radius: number; active: boolean }
  >();
  private movingPreyParticleById = new Map<string, MovingPreyParticle[]>();
  private movingPreySpawnAccById = new Map<string, number>();
  private latest = new Map<string, NetPlayer>();
  private mouseCanvasX = 0;
  private mouseCanvasY = 0;
  private boostHeld = false;
  private gameOverLocal = false;
  private lastKnownScore = 0;
  private localInputSequenceNumber = 0;
  private pendingInputs: PendingPredictedInput[] = [];
  private predictedLocal: PredictedLocalState | null = null;
  private localVisualPos: { x: number; y: number; angle: number } | null = null;
  private localVisualSegments: Vec2[] = [];
  /** 논리 머리 대비 화면 표시용 누적 오차(리컨실 시 갱신, 매 틱 ERROR_OFFSET_DECAY) */
  private errorOffset = { x: 0, y: 0 };
  /** pendingInputs 리플레이 중 — 예측 path/렌더 히스토리에 중간 스텝을 쌓지 않음 */
  private inPendingInputReplay = false;
  private predictionAccumulator = 0;
  private reconciledFlashUntilMs = 0;
  private rttEstimateMs = 100;
  private localPhysicsPrev: LocalPhysicsFrame | null = null;
  private localPhysicsCurr: LocalPhysicsFrame | null = null;
  /** 타인: 서버 머리 목표에 보간되는 표시용 머리 */
  private remoteSmoothedHead = new Map<string, { x: number; y: number; angle: number }>();
  /** 타인: 서버 꼬리 없음 — positionHistory 샘플로만 채움(맵 이름은 레거시) */
  private remoteSimulatedSegments = new Map<string, Vec2[]>();

  /** 서버 state 수신 시에만 갱신 — 매 프레임 latest 참조 안 함 */
  private minimapDots: MinimapDot[] = [];
  private debugPingMs = 0;
  private fpsEma = 60;
  private lastFpsSampleT = 0;
  /** 마지막 state 기준 서버에 존재하는 플레이어 id (렌더 전 정리용) */
  private lastStatePlayerIds = new Set<string>();
  /** 플레이어별 증강 선택 순간 VFX 종료 시각(performance.now) */
  private augmentVfxEndByPlayer = new Map<string, number>();
  private static readonly AUGMENT_VFX_MS = 2000;
  /** 서버 PvP와 동일: 머리(i===0) 판정 반지름 (매우 관대) */
  private static readonly PVP_HEAD_HITBOX_RADIUS_RATIO = 0.4;
  /** 서버 PvP와 동일: 몸통(i>0) 판정 반지름 (매우 관대) */
  private static readonly PVP_BODY_HITBOX_RADIUS_RATIO = 0.4;
  private static readonly MOVING_PREY_LERP_PER_SEC = 16;
  private static readonly MOVING_PREY_PARTICLE_INTERVAL = 0.045;
  private static readonly MOVING_PREY_MAX_PARTICLES_PER_PREY = 36;

  /**
   * 시각적 머리 궤적: 매 렌더마다 [0]에 최신 좌표 unshift, 인덱스 증가 = 과거.
   * pendingInputs 리플레이(inPendingInputReplay) 중에는 기록하지 않음.
   * 보관량은 몸 길이의 ~2배(호 길이) + 점 개수 상한으로 제한.
   */
  private positionHistoryByPlayerId = new Map<string, Vec2[]>();
  /** 꼬리 호 길이 상한 = segmentCount * SEGMENT_SPACING * 이 배율 */
  private static readonly POSITION_HISTORY_MAX_ARC_MULT = 2;
  /** 점 개수 폭주 방지 (고 FPS) */
  private static readonly POSITION_HISTORY_MAX_POINTS_CAP = 4096;
  /** 점 개수 소프트 상한 ≈ segmentCount 배수 (호 제한과 함께 적용) */
  private static readonly POSITION_HISTORY_POINTS_PER_SEGMENT_BUDGET = 96;

  /**
   * true면 서버 PvP 판정과 비슷한 원을 표시.
   * 본인=예측+보간 몸, 타인=시뮬 꼬리(서버 머리만 수신).
   */
  private showPvpHitboxOverlay = false;
  /** `?reconcileDebug=1` 일 때만 리와인드 시 RECONCILED 텍스트 표시 */
  private showReconcileDebugFlash = false;

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly ctx: CanvasRenderingContext2D,
    private readonly socket: Socket
  ) {
    if (typeof window !== "undefined") {
      const q = new URLSearchParams(window.location.search);
      if (q.get("hitbox") === "1" || q.get("hitbox") === "true") {
        this.showPvpHitboxOverlay = true;
      }
      if (q.get("reconcileDebug") === "1" || q.get("reconcileDebug") === "true") {
        this.showReconcileDebugFlash = true;
      }
    }
  }

  /** 멀티플레이 PvP 판정 원 표시 토글 (키보드 H에서 호출) */
  togglePvpHitboxOverlay(): void {
    this.showPvpHitboxOverlay = !this.showPvpHitboxOverlay;
  }

  getPvpHitboxOverlay(): boolean {
    return this.showPvpHitboxOverlay;
  }

  resize(w: number, h: number): void {
    this.viewW = w;
    this.viewH = h;
    this.canvas.width = w;
    this.canvas.height = h;
  }

  setMouse(screenX: number, screenY: number): void {
    const rect = this.canvas.getBoundingClientRect();
    const scaleX = this.canvas.width / rect.width;
    const scaleY = this.canvas.height / rect.height;
    this.mouseCanvasX = (screenX - rect.left) * scaleX;
    this.mouseCanvasY = (screenY - rect.top) * scaleY;
  }

  setBoost(on: boolean): void {
    this.boostHeld = on;
  }

  getScore(): number {
    return Math.floor(this.lastKnownScore);
  }

  /** latest 기준 화면에 반영 중인 AI 봇 수(렌더/UI 동기화용) */
  getDisplayedBotCount(): number {
    let n = 0;
    for (const p of this.latest.values()) {
      if (p.isBot) n++;
    }
    return n;
  }

  isGameOver(): boolean {
    return this.gameOverLocal;
  }

  requestRespawn(): void {
    this.gameOverLocal = false;
    this.socket.emit("respawn");
  }

  applyWelcome(data: {
    myId: string;
    map: { width: number; height: number };
    foods: NetFood[];
    you: NetPlayer;
    players: NetPlayer[];
    botCount?: number;
    /** 다수 황금 먹이 (권장) */
    movingPreys?: NetMovingPrey[];
    /** 구버전 단일 필드 */
    movingPrey?: NetMovingPrey;
  }): void {
    this.myId = data.myId;
    this.mapW = data.map.width;
    this.mapH = data.map.height;
    this.foods.clear();
    for (const f of data.foods) {
      this.foods.set(f.id, { ...f });
    }
    if (Array.isArray(data.movingPreys)) {
      this.applyMovingPreyList(data.movingPreys, true);
    } else if (data.movingPrey) {
      this.applyMovingPreyList([data.movingPrey], true);
    } else {
      this.clearMovingPreyClientState();
    }
    this.gameOverLocal = false;
    const youN = this.normalizeNetPlayer(data.you);
    if (Number.isFinite(youN.x) && Number.isFinite(youN.y)) {
      this.cam.x = youN.x;
      this.cam.y = youN.y;
    }

    const putNet = (p: NetPlayer): void => {
      const n = this.normalizeNetPlayer(p);
      this.latest.set(n.id, { ...n, segments: [] });
    };
    this.latest.clear();
    putNet(data.you);
    for (const p of data.players) putNet(p);

    this.lastStatePlayerIds = new Set([
      data.you.id,
      ...data.players.map((p) => p.id),
    ]);
    this.remoteSmoothedHead.clear();
    this.remoteSimulatedSegments.clear();
    this.positionHistoryByPlayerId.clear();
    for (const p of data.players) {
      const q = this.normalizeNetPlayer(p);
      this.remoteSmoothedHead.set(q.id, { x: q.x, y: q.y, angle: q.angle });
      const n = Math.max(1, q.length);
      this.remoteSimulatedSegments.set(
        q.id,
        Array.from({ length: n }, () => ({ x: q.x, y: q.y }))
      );
    }
    this.localInputSequenceNumber = 0;
    this.pendingInputs = [];
    this.predictionAccumulator = 0;
    this.rttEstimateMs = 100;
    this.initPredictedFromServer(youN);
    this.rebuildMinimapFromNetList([data.you, ...data.players]);
    this.hideAugmentOverlay();
  }

  /** 서버 remove_player(또는 배치)로 즉시 제거 */
  removePlayersByIds(ids: string[]): void {
    for (const id of ids) {
      this.latest.delete(id);
      this.lastStatePlayerIds.delete(id);
      this.remoteSmoothedHead.delete(id);
      this.remoteSimulatedSegments.delete(id);
      this.positionHistoryByPlayerId.delete(id);
    }
    this.rebuildMinimapFromNetList([...this.latest.values()]);
  }

  private pruneStalePlayersFromLastState(): void {
    if (this.lastStatePlayerIds.size === 0 || !this.myId) return;
    for (const id of [...this.latest.keys()]) {
      if (id === this.myId) continue;
      if (!this.lastStatePlayerIds.has(id)) {
        this.latest.delete(id);
        this.remoteSmoothedHead.delete(id);
        this.remoteSimulatedSegments.delete(id);
        this.positionHistoryByPlayerId.delete(id);
      }
    }
  }

  onMovingPreyUpdate(payload: NetMovingPrey[]): void {
    this.applyMovingPreyList(payload, false);
  }

  private clearMovingPreyClientState(): void {
    this.movingPreyList = [];
    this.movingPreyVisualById.clear();
    this.movingPreyParticleById.clear();
    this.movingPreySpawnAccById.clear();
  }

  private applyMovingPreyList(list: NetMovingPrey[], snap: boolean): void {
    this.movingPreyList = Array.isArray(list) ? list.map((p) => ({ ...p })) : [];
    const ids = new Set(this.movingPreyList.map((p) => p.id));
    for (const id of this.movingPreyVisualById.keys()) {
      if (!ids.has(id)) {
        this.movingPreyVisualById.delete(id);
        this.movingPreyParticleById.delete(id);
        this.movingPreySpawnAccById.delete(id);
      }
    }
    for (const mp of this.movingPreyList) {
      let vis = this.movingPreyVisualById.get(mp.id);
      if (!vis) {
        vis = {
          x: mp.x,
          y: mp.y,
          angle: mp.angle,
          radius: Math.max(4, mp.radius),
          active: !!mp.active,
        };
        this.movingPreyVisualById.set(mp.id, vis);
        if (!this.movingPreyParticleById.has(mp.id)) {
          this.movingPreyParticleById.set(mp.id, []);
        }
        if (!this.movingPreySpawnAccById.has(mp.id)) {
          this.movingPreySpawnAccById.set(mp.id, 0);
        }
      }
      if (snap || (mp.active && !vis.active)) {
        vis.x = mp.x;
        vis.y = mp.y;
        vis.angle = mp.angle;
      }
      vis.radius = Math.max(4, mp.radius);
      vis.active = !!mp.active;
    }
  }

  onState(data: {
    t: number;
    players: NetPlayer[];
    foodRemove: number[];
    foodAdd: NetFood[];
  }): void {
    let serverMe: NetPlayer | null = null;
    for (const id of data.foodRemove) {
      this.foods.delete(id);
    }
    for (const f of data.foodAdd) {
      this.foods.set(f.id, { ...f });
    }

    for (const p of data.players) {
      const n = this.normalizeNetPlayer(p);
      this.latest.set(n.id, { ...n, segments: [] });

      if (p.id === this.myId) {
        this.lastKnownScore = p.score;
        serverMe = { ...n, segments: [] };
      }
    }

    for (const id of [...this.latest.keys()]) {
      if (!data.players.some((p) => p.id === id)) {
        this.latest.delete(id);
        this.remoteSmoothedHead.delete(id);
        this.remoteSimulatedSegments.delete(id);
        this.positionHistoryByPlayerId.delete(id);
      }
    }

    this.lastStatePlayerIds = new Set(data.players.map((p) => p.id));
    this.rebuildMinimapFromNetList(data.players);
    if (serverMe) this.reconcileLocalPrediction(serverMe);
  }

  onYouDied(_payload: { reason: string; score: number }): void {
    this.gameOverLocal = true;
    this.pendingInputs = [];
    if (this.predictedLocal) this.predictedLocal.alive = false;
  }

  showAugmentChoice(data: { threshold: number; choices: AugmentChoice[] }): void {
    const overlay = document.getElementById("augment-overlay");
    const hint = document.getElementById("augment-threshold-hint");
    const cardsEl = document.getElementById("augment-cards");
    if (!overlay || !hint || !cardsEl) return;

    hint.textContent = `${data.threshold}점 돌파 — 증강을 하나 선택하세요.`;
    cardsEl.replaceChildren();

    const tierClass = (tier: string): string =>
      tier === "gold" ? "tier-gold" : "tier-silver";
    const tierLabel = (tier: string): string =>
      tier === "gold" ? "골드" : "실버";

    for (const c of data.choices) {
      const card = document.createElement("div");
      card.className = `augment-card ${tierClass(c.tier)}`;
      card.setAttribute("role", "button");
      card.tabIndex = 0;

      const tierEl = document.createElement("div");
      tierEl.className = "augment-card-tier";
      tierEl.textContent = `[${tierLabel(c.tier)}]`;

      const nameEl = document.createElement("div");
      nameEl.className = "augment-card-name";
      nameEl.textContent = c.name;

      const descEl = document.createElement("div");
      descEl.className = "augment-card-desc";
      descEl.textContent = c.description;

      card.append(tierEl, nameEl, descEl);

      const pick = (): void => {
        this.socket.emit("select_augment", { id: c.id });
        this.hideAugmentOverlay();
      };
      card.addEventListener("click", pick);
      card.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          pick();
        }
      });

      cardsEl.appendChild(card);
    }

    overlay.classList.remove("hidden");
    overlay.setAttribute("aria-hidden", "false");
  }

  hideAugmentOverlay(): void {
    const overlay = document.getElementById("augment-overlay");
    const cardsEl = document.getElementById("augment-cards");
    if (cardsEl) cardsEl.replaceChildren();
    if (overlay) {
      overlay.classList.add("hidden");
      overlay.setAttribute("aria-hidden", "true");
    }
  }

  triggerAugmentVfxForPlayer(playerId: string): void {
    const now = performance.now();
    this.augmentVfxEndByPlayer.set(
      playerId,
      now + MultiplayerGame.AUGMENT_VFX_MS
    );
  }

  setDebugPing(ms: number): void {
    this.debugPingMs = ms;
  }

  private viewScale(): number {
    return 1;
  }

  private halfWorldW(): number {
    return this.viewW / (2 * this.viewScale());
  }

  private halfWorldH(): number {
    return this.viewH / (2 * this.viewScale());
  }

  private rebuildMinimapFromNetList(players: NetPlayer[]): void {
    const dots: MinimapDot[] = [];
    for (const p of players) {
      if (!p.alive) continue;
      if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
      dots.push({ wx: p.x, wy: p.y, self: p.id === this.myId });
    }
    this.minimapDots = dots;
  }

  private normalizeNetPlayer(p: NetPlayer): NetPlayer {
    const { segments: _wireSegmentsIgnored, ...base } = p;
    let length: number = Number(GC.INITIAL_SEGMENTS);
    if (typeof base.length === "number" && Number.isFinite(base.length)) {
      length = Math.max(0, Math.floor(base.length));
    } else if (_wireSegmentsIgnored && _wireSegmentsIgnored.length > 0) {
      length = _wireSegmentsIgnored.length;
    }
    const speed = typeof base.speed === "number" && Number.isFinite(base.speed) ? base.speed : 0;
    return { ...base, length, speed };
  }

  /** 서버 initSnakePathAt 와 유사 — 예측용 path 시드 */
  private buildPathBehindHead(px: number, py: number, ang: number): Vec2[] {
    const path: Vec2[] = [];
    const fx = Math.cos(ang);
    const fy = Math.sin(ang);
    for (let i = 0; i < 50; i++) {
      path.push({
        x: px - fx * i * GC.SEGMENT_SPACING * 0.45,
        y: py - fy * i * GC.SEGMENT_SPACING * 0.45,
      });
    }
    return path;
  }

  /** 히스토리가 비었을 때 직선 꼬리로 시드 — 이후 프레임은 머리 궤적만 따름 */
  private seedPositionHistoryIfEmpty(
    history: Vec2[],
    headX: number,
    headY: number,
    angle: number,
    segmentCount: number
  ): void {
    if (history.length > 0) return;
    const fx = Math.cos(angle);
    const fy = Math.sin(angle);
    const sp = GC.SEGMENT_SPACING;
    const steps = Math.min(56, Math.max(14, segmentCount + 10));
    history.push({ x: headX, y: headY });
    for (let k = 1; k < steps; k++) {
      history.push({
        x: headX - fx * k * sp * 0.9,
        y: headY - fy * k * sp * 0.9,
      });
    }
  }

  /** 매 렌더 프레임 시각 머리를 [0]에 기록 (requestAnimationFrame 루프 = draw 직전 advance) */
  private appendEveryFrameVisualSample(
    history: Vec2[],
    visualX: number,
    visualY: number
  ): void {
    history.unshift({ x: visualX, y: visualY });
  }

  private historyPolylineArcLength(history: Vec2[]): number {
    if (history.length < 2) return 0;
    let total = 0;
    for (let i = 0; i < history.length - 1; i++) {
      total += this.dist(history[i], history[i + 1]);
    }
    return total;
  }

  /**
   * 몸통 길이의 ~2배까지 호만 유지(가장 오래된 점부터 제거) + 점 개수 상한.
   */
  private trimPositionHistory(history: Vec2[], segmentCount: number): void {
    const sp = GC.SEGMENT_SPACING;
    const n = Math.max(1, segmentCount);
    const maxArc =
      sp * n * MultiplayerGame.POSITION_HISTORY_MAX_ARC_MULT +
      sp * 4;
    let total = this.historyPolylineArcLength(history);
    while (history.length > 2 && total > maxArc) {
      const a = history[history.length - 2];
      const b = history[history.length - 1];
      total -= this.dist(a, b);
      history.pop();
    }
    const pointCap = Math.min(
      MultiplayerGame.POSITION_HISTORY_MAX_POINTS_CAP,
      Math.max(48, n * MultiplayerGame.POSITION_HISTORY_POINTS_PER_SEGMENT_BUDGET)
    );
    while (history.length > pointCap) {
      history.pop();
    }
  }

  /**
   * 시각 머리 → history[0] → history[1] … 폴리라인을 따라 dist만큼 떨어진 지점(서브픽셀 lerp).
   * 리컨실 직후 시각 머리와 history[0]가 잠시 어긋나도 첫 몸 마디가 끊기지 않게 함.
   */
  private sampleAlongVisualHeadTrail(
    visualHeadX: number,
    visualHeadY: number,
    history: Vec2[],
    distFromVisualHead: number
  ): Vec2 {
    if (distFromVisualHead <= 0) return { x: visualHeadX, y: visualHeadY };
    const chain: Vec2[] =
      history.length > 0
        ? [{ x: visualHeadX, y: visualHeadY }, ...history]
        : [{ x: visualHeadX, y: visualHeadY }];
    let remaining = distFromVisualHead;
    for (let i = 0; i < chain.length - 1; i++) {
      const a = chain[i];
      const b = chain[i + 1];
      const len = this.dist(a, b);
      if (len < 1e-9) continue;
      if (remaining <= len) {
        const t = remaining / len;
        return { x: lerp(a.x, b.x, t), y: lerp(a.y, b.y, t) };
      }
      remaining -= len;
    }
    const tail = chain[chain.length - 1];
    if (chain.length >= 2) {
      const prev = chain[chain.length - 2];
      let bx = tail.x - prev.x;
      let by = tail.y - prev.y;
      const bl = Math.hypot(bx, by);
      if (bl < 1e-9) return { x: tail.x, y: tail.y };
      bx /= bl;
      by /= bl;
      return { x: tail.x + bx * remaining, y: tail.y + by * remaining };
    }
    return { x: tail.x, y: tail.y };
  }

  private ensureSegmentBuffer(
    existing: Vec2[] | undefined,
    n: number,
    hx: number,
    hy: number
  ): Vec2[] {
    if (existing && existing.length === n) return existing;
    return Array.from({ length: n }, () => ({ x: hx, y: hy }));
  }

  private rebuildSegmentsFromHistory(
    visualHeadX: number,
    visualHeadY: number,
    history: Vec2[],
    segmentCount: number,
    existing: Vec2[] | undefined
  ): Vec2[] {
    const n = Math.max(1, segmentCount);
    const out = this.ensureSegmentBuffer(existing, n, visualHeadX, visualHeadY);
    const sp = GC.SEGMENT_SPACING;
    out[0].x = visualHeadX;
    out[0].y = visualHeadY;
    for (let i = 1; i < n; i++) {
      const p = this.sampleAlongVisualHeadTrail(visualHeadX, visualHeadY, history, i * sp);
      out[i].x = p.x;
      out[i].y = p.y;
    }
    return out;
  }

  private updateTrailForPlayerId(
    id: string,
    visualHeadX: number,
    visualHeadY: number,
    angle: number,
    segmentCount: number,
    existingSegments: Vec2[] | undefined
  ): Vec2[] {
    let hist = this.positionHistoryByPlayerId.get(id);
    if (!hist) {
      hist = [];
      this.positionHistoryByPlayerId.set(id, hist);
    }
    this.seedPositionHistoryIfEmpty(hist, visualHeadX, visualHeadY, angle, segmentCount);
    if (!(id === this.myId && this.inPendingInputReplay)) {
      this.appendEveryFrameVisualSample(hist, visualHeadX, visualHeadY);
    }
    this.trimPositionHistory(hist, segmentCount);
    return this.rebuildSegmentsFromHistory(
      visualHeadX,
      visualHeadY,
      hist,
      segmentCount,
      existingSegments
    );
  }

  private syncLocalPhysicsSnapshotAfterReconcile(): void {
    const snap = this.captureLocalPhysicsFrame();
    if (!snap) return;
    const segments = snap.segments.map((s) => ({ ...s }));
    const head = { ...snap.head };
    this.localPhysicsPrev = { head: { ...head }, segments: segments.map((s) => ({ ...s })) };
    this.localPhysicsCurr = { head: { ...head }, segments: segments.map((s) => ({ ...s })) };
  }

  /**
   * 히스토리만 갱신된 뒤(경로 일괄 이동 직후) 시각 머리 기준으로 몸 마디만 즉시 재샘플.
   * unshift/trim 없이 draw 전에 화면과 일치시킴.
   */
  private refreshLocalVisualSegmentsFromHistory(): void {
    if (!this.predictedLocal?.alive || !this.localVisualPos) return;
    const hist = this.positionHistoryByPlayerId.get(this.myId);
    if (!hist || hist.length === 0) return;
    const sc = Math.max(1, this.predictedLocal.segmentCount);
    this.localVisualSegments = this.rebuildSegmentsFromHistory(
      this.localVisualPos.x,
      this.localVisualPos.y,
      hist,
      sc,
      this.localVisualSegments
    );
  }

  /**
   * 렌더 프레임마다: tick에서 보간된 시각적 머리(로컬=localVisualPos, 타인=remoteSmoothedHead)만 기록·샘플.
   * 서버 원시 좌표가 아닌 “지금 그리는 머리” 궤적이 곧 경로가 됨.
   */
  private advanceClientTrailRendering(): void {
    for (const pl of this.latest.values()) {
      if (!pl.alive) continue;

      if (pl.id === this.myId) {
        if (!this.predictedLocal?.alive || !this.localVisualPos) continue;
        const hx = this.localVisualPos.x;
        const hy = this.localVisualPos.y;
        const ang = this.localVisualPos.angle;
        const sc = Math.max(1, this.predictedLocal.segmentCount);
        this.localVisualSegments = this.updateTrailForPlayerId(
          pl.id,
          hx,
          hy,
          ang,
          sc,
          this.localVisualSegments
        );
        continue;
      }

      const head = this.remoteSmoothedHead.get(pl.id);
      if (!head) continue;
      const segCount = Math.max(1, pl.length);
      let segs = this.remoteSimulatedSegments.get(pl.id);
      if (!segs || segs.length !== segCount) {
        segs = Array.from({ length: segCount }, () => ({ x: head.x, y: head.y }));
        this.remoteSimulatedSegments.set(pl.id, segs);
      }
      const next = this.updateTrailForPlayerId(
        pl.id,
        head.x,
        head.y,
        head.angle,
        segCount,
        segs
      );
      this.remoteSimulatedSegments.set(pl.id, next);
    }
  }

  private updateRemoteSnakeSimulation(dt: number): void {
    const k = Math.min(1, 0.22 * dt * 60);
    for (const [id, pl] of this.latest.entries()) {
      if (id === this.myId) continue;
      if (!pl.alive) {
        this.remoteSmoothedHead.delete(id);
        this.remoteSimulatedSegments.delete(id);
        this.positionHistoryByPlayerId.delete(id);
        continue;
      }
      if (!this.remoteSmoothedHead.has(id)) {
        this.remoteSmoothedHead.set(id, { x: pl.x, y: pl.y, angle: pl.angle });
      }
      const head = this.remoteSmoothedHead.get(id)!;
      head.x = lerp(head.x, pl.x, k);
      head.y = lerp(head.y, pl.y, k);
      head.angle = lerpAngle(head.angle, pl.angle, k);

      const n = Math.max(1, pl.length);
      let segs = this.remoteSimulatedSegments.get(id);
      if (!segs || segs.length !== n) {
        segs = Array.from({ length: n }, () => ({ x: head.x, y: head.y }));
        this.remoteSimulatedSegments.set(id, segs);
      }
    }
  }

  private mouseWorld(): Vec2 {
    const s = this.viewScale();
    return {
      x: this.cam.x + (this.mouseCanvasX - this.viewW / 2) / s,
      y: this.cam.y + (this.mouseCanvasY - this.viewH / 2) / s,
    };
  }

  private mapHalfX(): number {
    return this.mapW * 0.5;
  }

  private mapHalfY(): number {
    return this.mapH * 0.5;
  }

  /** 본인·타인 모두 렌더 직전 advanceClientTrailRendering 이 채운 segments(경로 히스토리 샘플) */
  private segmentsForRender(id: string): Vec2[] {
    if (id === this.myId && this.predictedLocal?.alive) {
      return this.localVisualSegments.length > 0
        ? this.localVisualSegments
        : this.predictedSegmentsFromPath();
    }
    const pl = this.latest.get(id);
    if (!pl || !pl.alive) return [];
    const sim = this.remoteSimulatedSegments.get(id);
    return sim && sim.length > 0 ? sim : [];
  }

  private dist(a: Vec2, b: Vec2): number {
    return Math.hypot(a.x - b.x, a.y - b.y);
  }

  private pointAlongPath(path: Vec2[], distFromHead: number): Vec2 {
    if (path.length === 0) return { x: 0, y: 0 };
    if (distFromHead <= 0) return { ...path[0] };
    let remaining = distFromHead;
    for (let i = 0; i < path.length - 1; i++) {
      const a = path[i];
      const b = path[i + 1];
      const len = this.dist(a, b);
      if (len < 1e-6) continue;
      if (remaining <= len) {
        const t = remaining / len;
        return { x: lerp(a.x, b.x, t), y: lerp(a.y, b.y, t) };
      }
      remaining -= len;
    }
    return { ...path[path.length - 1] };
  }

  private predictedSegmentsFromPath(): Vec2[] {
    const p = this.predictedLocal;
    if (!p) return [];
    const out: Vec2[] = [];
    for (let i = 0; i < p.segmentCount; i++) {
      out.push(this.pointAlongPath(p.path, i * GC.SEGMENT_SPACING));
    }
    return out;
  }

  private captureLocalPhysicsFrame(): LocalPhysicsFrame | null {
    if (!this.predictedLocal || !this.predictedLocal.alive) return null;
    return {
      head: {
        x: this.predictedLocal.x,
        y: this.predictedLocal.y,
        angle: this.predictedLocal.angle,
      },
      segments: this.predictedSegmentsFromPath(),
    };
  }

  private initPredictedFromServer(serverMe: NetPlayer, resetVisual = true): void {
    const sn = this.normalizeNetPlayer(serverMe);
    const hx = sn.x;
    const hy = sn.y;
    const segCount = Math.max(1, sn.length || GC.INITIAL_SEGMENTS);
    this.predictedLocal = {
      x: hx,
      y: hy,
      angle: sn.angle,
      path: this.buildPathBehindHead(hx, hy, sn.angle),
      segmentCount: segCount,
      score: sn.score,
      alive: !!sn.alive,
    };
    if (resetVisual || !this.localVisualPos) {
      this.localVisualPos = { x: hx, y: hy, angle: sn.angle };
      this.localVisualSegments = this.predictedSegmentsFromPath();
      this.errorOffset = { x: 0, y: 0 };
      if (resetVisual) {
        this.positionHistoryByPlayerId.delete(this.myId);
      }
    }
    const snap = this.captureLocalPhysicsFrame();
    this.localPhysicsPrev = snap ? { head: { ...snap.head }, segments: snap.segments.map((s) => ({ ...s })) } : null;
    this.localPhysicsCurr = snap ? { head: { ...snap.head }, segments: snap.segments.map((s) => ({ ...s })) } : null;
  }

  private recordPredictedPath(): void {
    const p = this.predictedLocal;
    if (!p) return;
    if (p.path.length === 0) {
      p.path.push({ x: p.x, y: p.y });
      return;
    }
    const d = this.dist(p.path[0], { x: p.x, y: p.y });
    if (d > 0.35) p.path.unshift({ x: p.x, y: p.y });
    else p.path[0] = { x: p.x, y: p.y };
    const maxTrail = p.segmentCount * GC.SEGMENT_SPACING + GC.SEGMENT_SPACING * 24;
    let total = 0;
    for (let i = 0; i < p.path.length - 1; i++) total += this.dist(p.path[i], p.path[i + 1]);
    while (total > maxTrail && p.path.length > 3) {
      p.path.pop();
      total = 0;
      for (let i = 0; i < p.path.length - 1; i++) total += this.dist(p.path[i], p.path[i + 1]);
    }
  }

  private applyPredictedInput(input: { tx: number; ty: number; boost: boolean }, dt: number): number {
    const p = this.predictedLocal;
    if (!p || !p.alive) return 0;
    const dx = input.tx - p.x;
    const dy = input.ty - p.y;
    const len = Math.hypot(dx, dy);
    let turnAppliedAbs = 0;
    if (len >= GC.MOUSE_DEADZONE) {
      const target = Math.atan2(dy, dx);
      const d = normalizeAngleRad(target - p.angle);
      const turnStep = d * MultiplayerGame.ROTATION_SMOOTH * dt * 60;
      p.angle = normalizeAngleRad(p.angle + turnStep);
      turnAppliedAbs = Math.abs(turnStep);
    }
    const canBoost =
      input.boost && p.score > GC.MIN_BOOST_SCORE && p.segmentCount >= GC.MIN_BOOST_SEGMENTS;
    let speed = GC.BASE_SPEED_PER_SEC;
    if (canBoost) {
      speed *= GC.BOOST_SPEED_MULT;
      p.score = Math.max(0, p.score - GC.BOOST_SCORE_CONSUMPTION_RATE * dt);
    }
    p.segmentCount = Math.max(
      GC.INITIAL_SEGMENTS,
      GC.INITIAL_SEGMENTS + Math.floor(p.score / GC.SCORE_PER_GROW)
    );
    const step = speed * dt;
    p.x += Math.cos(p.angle) * step;
    p.y += Math.sin(p.angle) * step;
    if (!this.inPendingInputReplay) {
      this.recordPredictedPath();
    }
    return turnAppliedAbs;
  }

  private pendingPredictedSteps(): number {
    let n = 0;
    for (const p of this.pendingInputs) n += Math.max(0, p.steps);
    return n;
  }

  private simulatePredictedFixedSteps(
    input: { tx: number; ty: number; boost: boolean },
    dt: number
  ): {
    steps: number;
    angleTrace: number[];
    turnMagnitude: number;
    headingX: number;
    headingY: number;
  } {
    this.predictionAccumulator += dt;
    let steps = 0;
    let turnMagnitude = 0;
    const angleTrace: number[] = [];
    const maxSteps = Math.max(
      1,
      Math.floor(
        MultiplayerGame.MAX_PENDING_PREDICTION_SEC / MultiplayerGame.PREDICTION_FIXED_DT
      )
    );
    let budget = Math.max(0, maxSteps - this.pendingPredictedSteps());
    while (this.predictionAccumulator >= MultiplayerGame.PREDICTION_FIXED_DT && budget > 0) {
      const before = this.captureLocalPhysicsFrame();
      if (before) {
        this.localPhysicsPrev = {
          head: { ...before.head },
          segments: before.segments.map((s) => ({ ...s })),
        };
      }
      const turnAbs = this.applyPredictedInput(input, MultiplayerGame.PREDICTION_FIXED_DT);
      turnMagnitude = Math.max(turnMagnitude, turnAbs);
      const after = this.captureLocalPhysicsFrame();
      if (after) {
        this.localPhysicsCurr = {
          head: { ...after.head },
          segments: after.segments.map((s) => ({ ...s })),
        };
        angleTrace.push(after.head.angle);
      }
      this.predictionAccumulator -= MultiplayerGame.PREDICTION_FIXED_DT;
      steps++;
      budget--;
    }
    if (budget <= 0) {
      this.predictionAccumulator = Math.min(
        this.predictionAccumulator,
        MultiplayerGame.PREDICTION_FIXED_DT
      );
    }
    const p = this.predictedLocal;
    const headingX = p ? Math.cos(p.angle) : 1;
    const headingY = p ? Math.sin(p.angle) : 0;
    return { steps, angleTrace, turnMagnitude, headingX, headingY };
  }

  private replayPendingInput(pi: PendingPredictedInput): void {
    for (let s = 0; s < pi.steps; s++) {
      this.applyPredictedInput(pi.input, MultiplayerGame.PREDICTION_FIXED_DT);
    }
  }

  private updateLocalVisualSmoothing(dt: number): void {
    if (!this.predictedLocal || !this.predictedLocal.alive) return;
    if (!this.localVisualPos) {
      this.localVisualPos = {
        x: this.predictedLocal.x,
        y: this.predictedLocal.y,
        angle: this.predictedLocal.angle,
      };
    }
    this.errorOffset.x *= Math.pow(MultiplayerGame.ERROR_OFFSET_DECAY, dt * 60);
    this.errorOffset.y *= Math.pow(MultiplayerGame.ERROR_OFFSET_DECAY, dt * 60);

    const alpha = Math.max(
      0,
      Math.min(1, this.predictionAccumulator / MultiplayerGame.PREDICTION_FIXED_DT)
    );
    const prev = this.localPhysicsPrev ?? this.captureLocalPhysicsFrame();
    const curr = this.localPhysicsCurr ?? prev;
    const logicalX = prev && curr ? lerp(prev.head.x, curr.head.x, alpha) : this.predictedLocal.x;
    const logicalY = prev && curr ? lerp(prev.head.y, curr.head.y, alpha) : this.predictedLocal.y;
    const logicalA =
      prev && curr
        ? lerpAngle(prev.head.angle, curr.head.angle, alpha)
        : this.predictedLocal.angle;

    this.localVisualPos.x = logicalX + this.errorOffset.x;
    this.localVisualPos.y = logicalY + this.errorOffset.y;
    const ak = Math.min(1, MultiplayerGame.LOCAL_VISUAL_ANGLE_LERP * dt * 60);
    this.localVisualPos.angle = lerpAngle(this.localVisualPos.angle, logicalA, ak);
    /* 꼬리 마디는 advanceClientTrailRendering(매 렌더)에서 시각 머리 기준 positionHistory로 갱신 */
  }

  private reconcileLocalPrediction(serverMe: NetPlayer): void {
    if (!this.predictedLocal) this.initPredictedFromServer(serverMe);
    if (!this.predictedLocal) return;
    const respawnedNow = !this.predictedLocal.alive && !!serverMe.alive;
    if (respawnedNow) {
      // 리스폰 전 상태(죽기 직전 path/angle/physics frame)가 남아 있으면
      // 임계값 이내 보정에서 스킵되어도 시각/물리가 꼬일 수 있으므로 즉시 서버 상태로 재동기화.
      this.initPredictedFromServer(serverMe, true);
      this.pendingInputs = [];
      this.predictionAccumulator = 0;
      this.errorOffset = { x: 0, y: 0 };
      this.reconciledFlashUntilMs = 0;
      this.gameOverLocal = false;
      return;
    }
    const ackId = Math.max(0, Math.floor(serverMe.lastProcessedInputId ?? 0));
    const ackIndex = this.pendingInputs.findIndex((p) => p.id === ackId);
    const ackPending = ackIndex >= 0 ? this.pendingInputs[ackIndex] : null;
    const ackState = ackPending?.state ?? null;
    if (ackIndex >= 0) {
      const sampleRtt = Math.max(1, performance.now() - this.pendingInputs[ackIndex].sentAtMs);
      this.rttEstimateMs = this.rttEstimateMs * 0.85 + sampleRtt * 0.15;
    }
    const remaining =
      ackIndex >= 0
        ? this.pendingInputs.slice(ackIndex + 1)
        : this.pendingInputs.filter((p) => p.id > ackId);

    let needRewind = false;
    if (ackState && Number.isFinite(serverMe.x) && Number.isFinite(serverMe.y)) {
      const err = Math.hypot(ackState.x - serverMe.x, ackState.y - serverMe.y);
      const turningBonus =
        (ackPending?.turnMagnitude ?? 0) > MultiplayerGame.TURNING_THRESHOLD_RAD
          ? MultiplayerGame.TURNING_RECONCILE_BONUS_PX
          : 0;
      const snForLen = this.normalizeNetPlayer(serverMe);
      const snakeLen = Math.max(
        1,
        this.predictedLocal?.segmentCount ?? 0,
        snForLen.length
      );
      const currentThreshold = Math.max(48, snakeLen * 1.35);
      needRewind = err > currentThreshold + turningBonus;
    }
    if (!ackState) {
      // RTT 지연/큐 제한으로 ACK 입력이 사라졌을 수 있으므로 성급한 강제 보정 방지.
      needRewind = false;
    }

    if (needRewind) {
      /* 몸통은 서버와 동기화하지 않음. 예측 머리(논리)만 서버+리플레이로 맞추고 꼬리는 계속 positionHistory 추적. */
      const prevVisualHead = this.localVisualPos
        ? { x: this.localVisualPos.x, y: this.localVisualPos.y }
        : null;
      this.initPredictedFromServer(serverMe, false);
      this.inPendingInputReplay = true;
      try {
        for (const pi of remaining) {
          this.replayPendingInput(pi);
          if (this.predictedLocal) {
            pi.state = {
              x: this.predictedLocal.x,
              y: this.predictedLocal.y,
              angle: this.predictedLocal.angle,
            };
          }
        }
      } finally {
        this.inPendingInputReplay = false;
      }
      if (this.predictedLocal) {
        const lastPending = remaining.length > 0 ? remaining[remaining.length - 1] : null;
        if (
          lastPending &&
          lastPending.turnMagnitude > MultiplayerGame.TURNING_THRESHOLD_RAD
        ) {
          this.predictedLocal.angle = Math.atan2(lastPending.headingY, lastPending.headingX);
        }
        /* 렌더 꼬리와 무관: 예측 스냅/폴백용 스파인만 로컬에서 임시 생성 */
        this.predictedLocal.path = this.buildPathBehindHead(
          this.predictedLocal.x,
          this.predictedLocal.y,
          this.predictedLocal.angle
        );
      }
      if (this.predictedLocal && prevVisualHead) {
        this.errorOffset.x = prevVisualHead.x - this.predictedLocal.x;
        this.errorOffset.y = prevVisualHead.y - this.predictedLocal.y;
      }
      this.syncLocalPhysicsSnapshotAfterReconcile();
      this.refreshLocalVisualSegmentsFromHistory();
      if (this.showReconcileDebugFlash) {
        this.reconciledFlashUntilMs = performance.now() + MultiplayerGame.RECONCILED_FLASH_MS;
      }
    } else {
      this.predictedLocal.score = serverMe.score;
      this.predictedLocal.segmentCount = Math.max(1, this.normalizeNetPlayer(serverMe).length);
      this.predictedLocal.alive = !!serverMe.alive;
    }
    this.pendingInputs = remaining;
  }

  private localRenderPlayer(): NetPlayer | null {
    const serverMe = this.latest.get(this.myId);
    if (!serverMe) return null;
    if (!this.predictedLocal?.alive) return serverMe;
    return {
      ...serverMe,
      x: this.localVisualPos?.x ?? this.predictedLocal.x,
      y: this.localVisualPos?.y ?? this.predictedLocal.y,
      angle: this.localVisualPos?.angle ?? this.predictedLocal.angle,
      segments:
        this.localVisualSegments.length > 0
          ? this.localVisualSegments
          : this.predictedSegmentsFromPath(),
    };
  }

  private widthScale(score: number): number {
    return 1 + Math.min(score / GC.WIDTH_SCORE_DIV, GC.MAX_WIDTH_BONUS);
  }

  private headRadius(score: number): number {
    return GC.BASE_HEAD_R * this.widthScale(score);
  }

  private bodyRadius(score: number): number {
    return GC.BASE_BODY_R * this.widthScale(score);
  }

  tick(dt: number): void {
    if (!this.socket.connected || !this.myId) return;

    const mw = this.mouseWorld();
    const inputId = ++this.localInputSequenceNumber;
    const input = {
      tx: mw.x,
      ty: mw.y,
      boost: this.boostHeld,
    };
    this.socket.emit("input", {
      tx: input.tx,
      ty: input.ty,
      boost: input.boost,
      inputId,
    });
    const sim = this.simulatePredictedFixedSteps(input, dt);
    if (this.predictedLocal) {
      this.pendingInputs.push({
        id: inputId,
        input,
        steps: sim.steps,
        state: {
          x: this.predictedLocal.x,
          y: this.predictedLocal.y,
          angle: this.predictedLocal.angle,
        },
        angleTrace: sim.angleTrace,
        turnMagnitude: sim.turnMagnitude,
        headingX: sim.headingX,
        headingY: sim.headingY,
        sentAtMs: performance.now(),
      });
      const maxPendingSteps = Math.max(
        1,
        Math.floor(
          (Math.max(100, this.rttEstimateMs) * 0.5) /
            (MultiplayerGame.PREDICTION_FIXED_DT * 1000)
        )
      );
      while (this.pendingPredictedSteps() > maxPendingSteps && this.pendingInputs.length > 0) {
        this.pendingInputs.shift();
      }
    }

    const me = this.localRenderPlayer();
    const head = me?.segments?.[0];
    const hxHead = head?.x ?? me?.x;
    const hyHead = head?.y ?? me?.y;
    if (
      me?.alive &&
      typeof hxHead === "number" &&
      typeof hyHead === "number" &&
      Number.isFinite(hxHead) &&
      Number.isFinite(hyHead)
    ) {
      const k = Math.min(1, GC.CAMERA_LERP * dt * 60);
      const hx = this.mapHalfX();
      const hy = this.mapHalfY();
      const halfVw = this.halfWorldW();
      const halfVh = this.halfWorldH();
      const tx = Math.max(-hx + halfVw, Math.min(hx - halfVw, hxHead));
      const ty = Math.max(-hy + halfVh, Math.min(hy - halfVh, hyHead));
      this.cam.x = lerp(this.cam.x, tx, k);
      this.cam.y = lerp(this.cam.y, ty, k);
    }
    this.updateLocalVisualSmoothing(dt);
    this.updateRemoteSnakeSimulation(dt);
    this.updateMovingPreyVisual(dt);
  }

  private updateMovingPreyVisual(dt: number): void {
    if (this.movingPreyList.length === 0) return;

    const k = Math.min(1, MultiplayerGame.MOVING_PREY_LERP_PER_SEC * dt);
    for (const t of this.movingPreyList) {
      const vis = this.movingPreyVisualById.get(t.id);
      if (!vis) continue;
      const wasActive = vis.active;
      if (t.active && !wasActive) {
        vis.x = t.x;
        vis.y = t.y;
        vis.angle = t.angle;
      }
      vis.x = lerp(vis.x, t.x, k);
      vis.y = lerp(vis.y, t.y, k);
      vis.angle = lerpAngle(vis.angle, t.angle, k * 0.75);
      vis.radius = lerp(vis.radius, Math.max(4, t.radius), Math.min(1, k * 2));
      vis.active = t.active;

      let particles = this.movingPreyParticleById.get(t.id);
      if (!particles) {
        particles = [];
        this.movingPreyParticleById.set(t.id, particles);
      }
      let acc = this.movingPreySpawnAccById.get(t.id) ?? 0;
      if (t.active) {
        acc += dt;
        while (
          acc >= MultiplayerGame.MOVING_PREY_PARTICLE_INTERVAL &&
          particles.length < MultiplayerGame.MOVING_PREY_MAX_PARTICLES_PER_PREY
        ) {
          acc -= MultiplayerGame.MOVING_PREY_PARTICLE_INTERVAL;
          const back = vis.angle + Math.PI;
          const spread = (Math.random() - 0.5) * 1.1;
          const ang = back + spread;
          const spd = 12 + Math.random() * 38;
          particles.push({
            x: vis.x + Math.cos(ang) * (vis.radius * 0.35),
            y: vis.y + Math.sin(ang) * (vis.radius * 0.35),
            vx: Math.cos(ang) * spd * 0.15 + (Math.random() - 0.5) * 8,
            vy: Math.sin(ang) * spd * 0.15 + (Math.random() - 0.5) * 8,
            life: 1,
            maxLife: 0.55 + Math.random() * 0.45,
            size: 2 + Math.random() * 3.5,
          });
        }
      }
      this.movingPreySpawnAccById.set(t.id, acc);

      for (let i = particles.length - 1; i >= 0; i--) {
        const p = particles[i];
        p.life -= dt / p.maxLife;
        p.x += p.vx * dt;
        p.y += p.vy * dt;
        p.vx *= Math.pow(0.92, dt * 60);
        p.vy *= Math.pow(0.92, dt * 60);
        if (p.life <= 0) particles.splice(i, 1);
      }
      if (!t.active && particles.length === 0) {
        this.movingPreySpawnAccById.set(t.id, 0);
      }
    }
  }

  private worldToScreen(p: Vec2): Vec2 {
    const s = this.viewScale();
    return {
      x: this.viewW / 2 + (p.x - this.cam.x) * s,
      y: this.viewH / 2 + (p.y - this.cam.y) * s,
    };
  }

  private drawGrid(): void {
    const { ctx } = this;
    const halfW = this.halfWorldW();
    const halfH = this.halfWorldH();
    const left = this.cam.x - halfW;
    const top = this.cam.y - halfH;
    const right = left + halfW * 2;
    const bottom = top + halfH * 2;
    ctx.strokeStyle = "rgba(48, 54, 61, 0.55)";
    ctx.lineWidth = 1;
    const startX = Math.floor(left / GC.GRID_STEP) * GC.GRID_STEP;
    const startY = Math.floor(top / GC.GRID_STEP) * GC.GRID_STEP;
    for (let x = startX; x <= right; x += GC.GRID_STEP) {
      const sx = this.viewW / 2 + (x - this.cam.x);
      ctx.beginPath();
      ctx.moveTo(sx, 0);
      ctx.lineTo(sx, this.viewH);
      ctx.stroke();
    }
    for (let y = startY; y <= bottom; y += GC.GRID_STEP) {
      const sy = this.viewH / 2 + (y - this.cam.y);
      ctx.beginPath();
      ctx.moveTo(0, sy);
      ctx.lineTo(this.viewW, sy);
      ctx.stroke();
    }
  }

  private drawBounds(): void {
    const { ctx } = this;
    const hx = this.mapHalfX();
    const hy = this.mapHalfY();
    const corners: Vec2[] = [
      { x: -hx, y: -hy },
      { x: hx, y: -hy },
      { x: hx, y: hy },
      { x: -hx, y: hy },
    ];
    ctx.save();
    ctx.strokeStyle = "rgba(255, 100, 80, 0.95)";
    ctx.lineWidth = 10;
    ctx.shadowColor = "rgba(255, 80, 60, 0.85)";
    ctx.shadowBlur = 22;
    ctx.beginPath();
    const p0 = this.worldToScreen(corners[0]);
    ctx.moveTo(p0.x, p0.y);
    for (let i = 1; i < 4; i++) {
      const p = this.worldToScreen(corners[i]);
      ctx.lineTo(p.x, p.y);
    }
    ctx.closePath();
    ctx.stroke();
    ctx.shadowBlur = 0;
    ctx.strokeStyle = "rgba(40, 20, 18, 0.9)";
    ctx.lineWidth = 3;
    ctx.stroke();
    ctx.restore();
  }

  private foodOnScreen(f: NetFood): boolean {
    return this.worldPointOnScreen(f.x, f.y, f.r * 3 + 48);
  }

  private worldPointOnScreen(wx: number, wy: number, pad: number): boolean {
    const hw = this.halfWorldW() + pad;
    const hh = this.halfWorldH() + pad;
    return (
      wx >= this.cam.x - hw &&
      wx <= this.cam.x + hw &&
      wy >= this.cam.y - hh &&
      wy <= this.cam.y + hh
    );
  }

  private drawMovingPreyParticles(
    particles: MovingPreyParticle[],
    bright: boolean
  ): void {
    const { ctx } = this;
    const alphaMul = bright ? 0.65 : 0.55;
    const gradR = bright ? 2.4 : 2.2;
    for (const p of particles) {
      const s = this.worldToScreen({ x: p.x, y: p.y });
      const a = Math.max(0, p.life);
      ctx.save();
      ctx.globalCompositeOperation = "lighter";
      ctx.globalAlpha = a * alphaMul;
      const g = ctx.createRadialGradient(s.x, s.y, 0, s.x, s.y, p.size * gradR);
      if (bright) {
        g.addColorStop(0, `rgba(255, 236, 150, ${0.95 * a})`);
        g.addColorStop(0.45, `rgba(255, 210, 80, ${0.4 * a})`);
        g.addColorStop(1, "rgba(255, 200, 60, 0)");
      } else {
        g.addColorStop(0, `rgba(255, 230, 120, ${0.9 * a})`);
        g.addColorStop(0.5, `rgba(255, 200, 60, ${0.35 * a})`);
        g.addColorStop(1, "rgba(255, 180, 40, 0)");
      }
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(s.x, s.y, p.size, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
  }

  private drawOneMovingPrey(
    t: NetMovingPrey,
    vis: { x: number; y: number; angle: number; radius: number; active: boolean },
    particles: MovingPreyParticle[],
    nowMs: number
  ): void {
    if (!t.active) {
      this.drawMovingPreyParticles(particles, false);
      return;
    }

    const vx = vis.x;
    const vy = vis.y;
    const vr = vis.radius;
    const onScreen = this.worldPointOnScreen(vx, vy, vr * 3 + 48);
    if (!onScreen) {
      this.drawMovingPreyParticles(particles, false);
      return;
    }

    const { ctx } = this;
    const s = this.worldToScreen({ x: vx, y: vy });
    const pulse = 0.92 + 0.08 * Math.sin(nowMs * 0.006 + t.id.length * 0.07);
    const drawR = vr * pulse * 2.4;

    this.drawMovingPreyParticles(particles, true);

    ctx.save();
    ctx.globalCompositeOperation = "lighter";
    const outer = ctx.createRadialGradient(s.x, s.y, 0, s.x, s.y, drawR * 1.35);
    outer.addColorStop(0, "rgba(255, 248, 200, 0.5)");
    outer.addColorStop(0.35, "rgba(255, 215, 0, 0.22)");
    outer.addColorStop(0.7, "rgba(255, 180, 40, 0.08)");
    outer.addColorStop(1, "rgba(255, 160, 20, 0)");
    ctx.fillStyle = outer;
    ctx.shadowBlur = 42;
    ctx.shadowColor = "rgba(255, 215, 0, 0.85)";
    ctx.beginPath();
    ctx.arc(s.x, s.y, drawR * 1.2, 0, Math.PI * 2);
    ctx.fill();

    const core = ctx.createRadialGradient(
      s.x - vr * 0.25,
      s.y - vr * 0.25,
      0,
      s.x,
      s.y,
      vr * 1.15
    );
    core.addColorStop(0, "#fff8dc");
    core.addColorStop(0.35, "#FFD700");
    core.addColorStop(0.72, "#daa520");
    core.addColorStop(1, "rgba(120, 70, 10, 0.15)");
    ctx.shadowBlur = 28;
    ctx.shadowColor = "#FFD700";
    ctx.fillStyle = core;
    ctx.beginPath();
    ctx.arc(s.x, s.y, vr * pulse, 0, Math.PI * 2);
    ctx.fill();

    ctx.strokeStyle = "rgba(255, 255, 220, 0.55)";
    ctx.lineWidth = 2;
    ctx.shadowBlur = 12;
    ctx.shadowColor = "rgba(255, 235, 160, 0.9)";
    ctx.beginPath();
    ctx.arc(s.x, s.y, vr * pulse * 0.92, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }

  private drawMovingPrey(nowMs: number): void {
    for (const t of this.movingPreyList) {
      const vis = this.movingPreyVisualById.get(t.id);
      if (!vis) continue;
      const particles = this.movingPreyParticleById.get(t.id) ?? [];
      this.drawOneMovingPrey(t, vis, particles, nowMs);
    }
  }

  private drawFood(f: NetFood): void {
    if (!this.foodOnScreen(f)) return;
    const { ctx } = this;
    const s = this.worldToScreen(f);
    const g = ctx.createRadialGradient(
      s.x - f.r * 0.3,
      s.y - f.r * 0.3,
      0,
      s.x,
      s.y,
      f.r * 2.2
    );
    g.addColorStop(0, `hsla(${f.hue},${f.sat}%,${f.light + 22}%,1)`);
    g.addColorStop(0.45, `hsla(${f.hue},${f.sat}%,${f.light}%,0.95)`);
    g.addColorStop(1, `hsla(${f.hue},${f.sat}%,${f.light}%,0)`);
    ctx.save();
    ctx.globalCompositeOperation = "lighter";
    ctx.shadowBlur = 14;
    ctx.shadowColor = `hsl(${f.hue},${f.sat}%,60%)`;
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(s.x, s.y, f.r, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  /**
   * 그리기 전용: 인접 마디 방향 벡터 사이 꺾임이 클수록 중점 쪽으로 살짝 당겨
   * 원형 마디가 꺾임에서 덜 각지게 보이게 함(판정용 segments는 그대로).
   */
  private smoothedSegmentsForRender(segments: Vec2[]): Vec2[] {
    const m = segments.length;
    if (m < 3) return segments;
    const out = segments.map((s) => ({ x: s.x, y: s.y }));
    for (let i = 1; i < m - 1; i++) {
      const px = out[i - 1].x;
      const py = out[i - 1].y;
      const cx = out[i].x;
      const cy = out[i].y;
      const nx = out[i + 1].x;
      const ny = out[i + 1].y;
      const vInX = cx - px;
      const vInY = cy - py;
      const vOutX = nx - cx;
      const vOutY = ny - cy;
      const inL = Math.hypot(vInX, vInY);
      const outL = Math.hypot(vOutX, vOutY);
      if (inL < 1e-6 || outL < 1e-6) continue;
      const cosCorner =
        (vInX * vOutX + vInY * vOutY) / (inL * outL);
      const bend = Math.max(0, Math.min(1, 1 - cosCorner));
      if (bend < 0.035) continue;
      const mx = (px + nx) * 0.5;
      const my = (py + ny) * 0.5;
      const w = 0.11 + 0.14 * bend;
      out[i].x = cx + (mx - cx) * w;
      out[i].y = cy + (my - cy) * w;
    }
    return out;
  }

  private drawSnakePlayer(
    segments: Vec2[],
    angle: number,
    score: number,
    hueBase: number,
    isSelf: boolean,
    ghosting: boolean,
    invincible: boolean,
    nowMs: number
  ): void {
    if (segments.length === 0) return;
    const drawSegs = this.smoothedSegmentsForRender(segments);
    const { ctx } = this;
    const hr = this.headRadius(score);
    const br = this.bodyRadius(score);

    let alphaSolid = 1;
    let alphaNeon = 1;
    let eyeAlpha = 1;
    if (invincible) {
      const tw = 0.38 + 0.22 * Math.sin(nowMs * 0.012);
      alphaSolid = tw;
      alphaNeon = tw * 0.9;
      eyeAlpha = Math.min(1, tw + 0.28);
    } else if (ghosting) {
      alphaSolid = 0.42;
      alphaNeon = 0.38;
      eyeAlpha = 0.55;
    }

    const drawLayer = (neon: boolean): void => {
      for (let i = drawSegs.length - 1; i >= 0; i--) {
        const s = this.worldToScreen(drawSegs[i]);
        const isHead = i === 0;
        const r = isHead ? hr : br;
        const t = i / Math.max(1, drawSegs.length - 1);
        const hue = isSelf ? 138 + t * 42 : hueBase + t * 25;
        const light = isHead ? 58 : 44;
        if (neon) {
          ctx.globalCompositeOperation = "lighter";
          ctx.shadowBlur = isHead ? 28 : 18;
          ctx.shadowColor = `hsl(${hue}, 100%, 55%)`;
          ctx.fillStyle = `hsla(${hue}, 95%, ${light}%, 0.35)`;
        } else {
          ctx.globalCompositeOperation = "source-over";
          ctx.shadowBlur = 0;
          ctx.fillStyle = `hsl(${hue}, 62%, ${light}%)`;
        }
        ctx.beginPath();
        ctx.arc(s.x, s.y, r, 0, Math.PI * 2);
        ctx.fill();
      }
    };

    ctx.save();
    ctx.globalAlpha = alphaSolid;
    drawLayer(false);
    ctx.restore();
    ctx.save();
    ctx.globalAlpha = alphaNeon;
    drawLayer(true);
    ctx.restore();
    ctx.globalCompositeOperation = "source-over";
    ctx.shadowBlur = 0;
    ctx.globalAlpha = 1;

    const hs = this.worldToScreen(segments[0]);
    if (invincible) {
      const pulse = 0.25 + 0.35 * Math.sin(nowMs * 0.019);
      ctx.save();
      ctx.globalCompositeOperation = "lighter";
      ctx.strokeStyle = `rgba(220, 240, 255, ${pulse})`;
      ctx.lineWidth = 2;
      ctx.shadowBlur = 14;
      ctx.shadowColor = "rgba(180, 220, 255, 0.75)";
      ctx.beginPath();
      ctx.arc(
        hs.x,
        hs.y,
        hr + 5 + 4 * Math.sin(nowMs * 0.016),
        0,
        Math.PI * 2
      );
      ctx.stroke();
      ctx.restore();
    }

    this.drawEyes(hs.x, hs.y, hr, angle, eyeAlpha);
  }

  private drawEyes(
    cx: number,
    cy: number,
    headR: number,
    ang: number,
    alpha = 1
  ): void {
    const { ctx } = this;
    const perp = ang + Math.PI / 2;
    const spread = headR * 0.42;
    const forward = headR * 0.28;
    const ex = Math.cos(ang) * forward;
    const ey = Math.sin(ang) * forward;
    const px = Math.cos(perp) * spread;
    const py = Math.sin(perp) * spread;
    const whites = [
      { x: cx + ex + px, y: cy + ey + py },
      { x: cx + ex - px, y: cy + ey - py },
    ];
    for (const w of whites) {
      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.globalCompositeOperation = "lighter";
      ctx.shadowBlur = 8;
      ctx.shadowColor = "rgba(255,255,255,0.8)";
      ctx.fillStyle = "rgba(255,255,255,0.95)";
      ctx.beginPath();
      ctx.arc(w.x, w.y, headR * 0.22, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.fillStyle = "rgba(12, 16, 22, 0.92)";
      ctx.beginPath();
      ctx.arc(
        w.x + Math.cos(ang) * 2.2,
        w.y + Math.sin(ang) * 2.2,
        headR * 0.1,
        0,
        Math.PI * 2
      );
      ctx.fill();
      ctx.restore();
    }
    ctx.globalAlpha = 1;
  }

  private drawAugmentVfxBurst(
    segments: Vec2[],
    score: number,
    now: number,
    playerId: string
  ): void {
    const end = this.augmentVfxEndByPlayer.get(playerId);
    if (end == null || now >= end || segments.length === 0) {
      if (end != null && now >= end) this.augmentVfxEndByPlayer.delete(playerId);
      return;
    }
    const head = segments[0];
    const s = this.worldToScreen(head);
    const hr = this.headRadius(score);
    const life = (end - now) / MultiplayerGame.AUGMENT_VFX_MS;
    const { ctx } = this;
    const n = 40;
    ctx.save();
    ctx.globalCompositeOperation = "lighter";
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2 + now * 0.003;
      const wave = 0.5 + 0.5 * Math.sin(now * 0.018 + i * 0.7);
      const rad = hr * (1.4 + 3.2 * (1 - life) + wave * 0.9);
      const px = s.x + Math.cos(a) * rad;
      const py = s.y + Math.sin(a) * rad;
      const g = ctx.createRadialGradient(px, py, 0, px, py, hr * 0.55);
      g.addColorStop(0, `hsla(${138 + (i * 7) % 80}, 100%, 72%, ${0.45 * life})`);
      g.addColorStop(1, "hsla(200, 90%, 60%, 0)");
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(px, py, hr * 0.28, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.strokeStyle = `hsla(160, 100%, 65%, ${0.55 * life})`;
    ctx.lineWidth = 3;
    ctx.shadowBlur = 22;
    ctx.shadowColor = "rgba(126, 231, 135, 0.9)";
    ctx.beginPath();
    ctx.arc(s.x, s.y, hr * (2.4 + 2 * (1 - life)), 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }

  private drawMiniMap(): void {
    const { ctx } = this;
    const pad = 14;
    const mw = 168;
    const mh = 168;
    const mx0 = this.viewW - mw - pad;
    const my0 = this.viewH - mh - pad;
    const hx = this.mapHalfX();
    const hy = this.mapHalfY();

    ctx.save();
    ctx.fillStyle = "rgba(8, 10, 16, 0.92)";
    ctx.strokeStyle = "rgba(255, 100, 80, 0.75)";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.roundRect(mx0, my0, mw, mh, 6);
    ctx.fill();
    ctx.stroke();

    const innerPad = 5;
    const ix = mx0 + innerPad;
    const iy = my0 + innerPad;
    const iw = mw - innerPad * 2;
    const ih = mh - innerPad * 2;

    const wxToMx = (wx: number) => ix + ((wx + hx) / (hx * 2)) * iw;
    const wyToMy = (wy: number) => iy + ((wy + hy) / (hy * 2)) * ih;

    const gridN = 10;
    ctx.strokeStyle = "rgba(48, 54, 61, 0.5)";
    ctx.lineWidth = 1;
    for (let g = 1; g < gridN; g++) {
      const gx = ix + (iw * g) / gridN;
      const gy = iy + (ih * g) / gridN;
      ctx.beginPath();
      ctx.moveTo(gx, iy);
      ctx.lineTo(gx, iy + ih);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(ix, gy);
      ctx.lineTo(ix + iw, gy);
      ctx.stroke();
    }

    for (const d of this.minimapDots) {
      const px = wxToMx(d.wx);
      const py = wyToMy(d.wy);
      ctx.fillStyle = d.self ? "#ffffff" : "#ff3344";
      ctx.beginPath();
      ctx.arc(px, py, d.self ? 3.2 : 2.4, 0, Math.PI * 2);
      ctx.fill();
    }

    ctx.fillStyle = "rgba(200, 210, 220, 0.75)";
    ctx.font = "10px JetBrains Mono, ui-monospace, monospace";
    ctx.textAlign = "left";
    ctx.fillText("MAP", mx0 + 6, my0 + 13);
    ctx.restore();
  }

  private drawDebugPanel(now: number): void {
    const { ctx } = this;
    if (this.lastFpsSampleT <= 0) this.lastFpsSampleT = now;
    const fd = now - this.lastFpsSampleT;
    this.lastFpsSampleT = now;
    if (fd > 0 && fd < 500) {
      const inst = 1000 / fd;
      this.fpsEma = this.fpsEma * 0.92 + inst * 0.08;
    }

    const me = this.latest.get(this.myId);
    const px = me && Number.isFinite(me.x) ? Math.round(me.x) : 0;
    const py = me && Number.isFinite(me.y) ? Math.round(me.y) : 0;
    const totalPlayers = this.latest.size;
    let bots = 0;
    for (const p of this.latest.values()) {
      if (p.isBot && p.alive) bots++;
    }

    const lines = [
      `pos  ${px}, ${py}`,
      `players  ${totalPlayers}`,
      `bots  ${bots}`,
      `ping  ${this.debugPingMs} ms`,
      `fps  ${Math.round(this.fpsEma)}`,
      this.showPvpHitboxOverlay
        ? "hitbox  ON  H=끔  (그리기=판정 동일)"
        : "hitbox  off  H=켜기",
    ];

    ctx.save();
    ctx.font = "12px JetBrains Mono, ui-monospace, monospace";
    ctx.textAlign = "left";
    const bx = 14;
    const by = 96;
    const lh = 16;
    const pad = 8;
    const tw = Math.max(...lines.map((l) => ctx.measureText(l).width));
    ctx.fillStyle = "rgba(6, 8, 13, 0.78)";
    ctx.strokeStyle = "rgba(126, 231, 135, 0.25)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.roundRect(bx - pad, by - pad, tw + pad * 2, lines.length * lh + pad * 2, 6);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = "rgba(220, 228, 236, 0.92)";
    for (let i = 0; i < lines.length; i++) {
      ctx.fillText(lines[i], bx, by + i * lh);
    }
    ctx.restore();
  }

  /**
   * 월드 좌표용 변환과 무관하게 캔버스 픽셀 좌표로 HUD만 최상단에 그림.
   */
  /** 본인=예측 몸, 타인=시뮬 몸 기준 원(서버 판정과 완전 일치는 아님). */
  private drawPvpHitboxWorldOverlay(): void {
    if (!this.showPvpHitboxOverlay) return;
    const { ctx } = this;
    const scale = this.viewScale();

    for (const p of this.latest.values()) {
      if (!p.alive) continue;
      const renderP = p.id === this.myId ? this.localRenderPlayer() ?? p : p;
      const segs = this.segmentsForRender(renderP.id);
      if (!segs.length) continue;
      const hr = this.headRadius(renderP.score);
      const br = this.bodyRadius(renderP.score);
      const isSelf = renderP.id === this.myId;
      ctx.save();
      ctx.setLineDash([]);
      ctx.lineWidth = isSelf ? 2.2 : 1.6;
      ctx.strokeStyle = isSelf
        ? "rgba(0, 255, 200, 0.95)"
        : "rgba(255, 100, 40, 0.9)";
      for (let i = 0; i < segs.length; i++) {
        const s = this.worldToScreen(segs[i]);
        const victimR =
          i === 0
            ? hr * MultiplayerGame.PVP_HEAD_HITBOX_RADIUS_RATIO
            : br * MultiplayerGame.PVP_BODY_HITBOX_RADIUS_RATIO;
        const r = victimR * scale;
        ctx.beginPath();
        ctx.arc(s.x, s.y, r, 0, Math.PI * 2);
        ctx.stroke();
      }
      ctx.restore();
    }
  }

  private drawScreenSpaceOverlay(now: number): void {
    const { ctx } = this;
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalCompositeOperation = "source-over";
    ctx.globalAlpha = 1;
    this.drawDebugPanel(now);
    this.drawMiniMap();
    if (this.showReconcileDebugFlash && now < this.reconciledFlashUntilMs) {
      const t = (this.reconciledFlashUntilMs - now) / MultiplayerGame.RECONCILED_FLASH_MS;
      ctx.save();
      ctx.font = "700 13px JetBrains Mono, ui-monospace, monospace";
      ctx.textAlign = "left";
      ctx.fillStyle = `rgba(255, 184, 108, ${0.45 + 0.45 * t})`;
      ctx.fillText(" RECONCILED ", 14, this.viewH - 18);
      ctx.restore();
    }
    ctx.restore();
  }

  draw(): void {
    const { ctx } = this;
    const now = performance.now();
    this.pruneStalePlayersFromLastState();
    this.advanceClientTrailRendering();
    ctx.fillStyle = "#06080d";
    ctx.fillRect(0, 0, this.viewW, this.viewH);
    this.drawGrid();
    this.drawBounds();

    for (const f of this.foods.values()) {
      this.drawFood(f);
    }
    this.drawMovingPrey(now);
    const ordered = [...this.latest.values()].sort((a, b) => {
      if (a.id === this.myId) return 1;
      if (b.id === this.myId) return -1;
      return 0;
    });

    for (const p of ordered) {
      if (!p.alive) continue;
      const renderP = p.id === this.myId ? this.localRenderPlayer() ?? p : p;
      const segs = this.segmentsForRender(renderP.id);
      if (segs.length === 0) continue;
      const dirAng =
        renderP.id === this.myId
          ? renderP.angle
          : this.remoteSmoothedHead.get(renderP.id)?.angle ?? renderP.angle;
      this.drawSnakePlayer(
        segs,
        dirAng,
        renderP.score,
        renderP.hue,
        renderP.id === this.myId,
        !!renderP.ghosting,
        !!renderP.isInvincible,
        now
      );
      this.drawAugmentVfxBurst(segs, renderP.score, now, renderP.id);
    }

    this.drawPvpHitboxWorldOverlay();

    this.drawScreenSpaceOverlay(now);
  }
}
