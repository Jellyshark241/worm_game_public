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

interface NetPlayer {
  id: string;
  name: string;
  x: number;
  y: number;
  angle: number;
  segments: Vec2[];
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

export class MultiplayerGame {
  private static readonly RECONCILE_ERROR_THRESHOLD_PX = 5;
  private static readonly LOCAL_VISUAL_LERP_PER_FRAME = 0.12;
  private static readonly PREDICTION_FIXED_DT = 1 / 40;
  private static readonly RECONCILED_FLASH_MS = 650;
  private static readonly MAX_PENDING_PREDICTION_SEC = 0.1;
  private static readonly ERROR_OFFSET_DECAY = 0.9;
  private static readonly TURNING_THRESHOLD_RAD = 0.02;
  private static readonly TURNING_RECONCILE_BONUS_PX = 2;
  private static readonly ROTATION_SMOOTH = GC.TURN_SMOOTH;

  private viewW = 0;
  private viewH = 0;
  private cam = { x: 0, y: 0 };
  private myId = "";
  private mapW: number = GC.MAP_WIDTH;
  private mapH: number = GC.MAP_HEIGHT;
  private foods = new Map<number, NetFood>();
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
  private localVisualErrorOffset = { x: 0, y: 0 };
  private predictionAccumulator = 0;
  private reconciledFlashUntilMs = 0;
  private rttEstimateMs = 100;
  private localPhysicsPrev: LocalPhysicsFrame | null = null;
  private localPhysicsCurr: LocalPhysicsFrame | null = null;
  private smoothedRemoteSegments = new Map<string, Vec2[]>();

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

  /**
   * true면 서버 PvP와 동일한 원(머리/몸 반지름)을 지렁이 위에 표시.
   * 실선 = 최신 state.segments(서버 권위), 타인만 점선 = 화면 보간 위치(그려지는 몸).
   */
  private showPvpHitboxOverlay = false;

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly ctx: CanvasRenderingContext2D,
    private readonly socket: Socket
  ) {
    if (typeof window !== "undefined") {
      const q = new URLSearchParams(window.location.search).get("hitbox");
      if (q === "1" || q === "true") this.showPvpHitboxOverlay = true;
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
  }): void {
    this.myId = data.myId;
    this.mapW = data.map.width;
    this.mapH = data.map.height;
    this.foods.clear();
    for (const f of data.foods) {
      this.foods.set(f.id, { ...f });
    }
    this.gameOverLocal = false;
    const head = data.you?.segments?.[0];
    if (head) {
      this.cam.x = head.x;
      this.cam.y = head.y;
    }

    const putNet = (p: NetPlayer): void => {
      this.latest.set(p.id, {
        ...p,
        segments: p.segments.map((s) => ({ ...s })),
      });
    };
    this.latest.clear();
    putNet(data.you);
    for (const p of data.players) putNet(p);

    this.lastStatePlayerIds = new Set([
      data.you.id,
      ...data.players.map((p) => p.id),
    ]);
    this.smoothedRemoteSegments.clear();
    for (const p of data.players) {
      this.smoothedRemoteSegments.set(
        p.id,
        p.segments.map((s) => ({ ...s }))
      );
    }
    this.localInputSequenceNumber = 0;
    this.pendingInputs = [];
    this.predictionAccumulator = 0;
    this.rttEstimateMs = 100;
    this.initPredictedFromServer(data.you);
    this.rebuildMinimapFromNetList([data.you, ...data.players]);
    this.hideAugmentOverlay();
  }

  /** 서버 remove_player(또는 배치)로 즉시 제거 */
  removePlayersByIds(ids: string[]): void {
    for (const id of ids) {
      this.latest.delete(id);
      this.lastStatePlayerIds.delete(id);
      this.smoothedRemoteSegments.delete(id);
    }
    this.rebuildMinimapFromNetList([...this.latest.values()]);
  }

  private pruneStalePlayersFromLastState(): void {
    if (this.lastStatePlayerIds.size === 0 || !this.myId) return;
    for (const id of [...this.latest.keys()]) {
      if (id === this.myId) continue;
      if (!this.lastStatePlayerIds.has(id)) {
        this.latest.delete(id);
        this.smoothedRemoteSegments.delete(id);
      }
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
      this.latest.set(p.id, { ...p, segments: p.segments.map((s) => ({ ...s })) });

      if (p.id === this.myId) {
        this.lastKnownScore = p.score;
        serverMe = { ...p, segments: p.segments.map((s) => ({ ...s })) };
      }
    }

    for (const id of [...this.latest.keys()]) {
      if (!data.players.some((p) => p.id === id)) {
        this.latest.delete(id);
        this.smoothedRemoteSegments.delete(id);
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
      const h = p.segments?.[0];
      if (!h) continue;
      dots.push({ wx: h.x, wy: h.y, self: p.id === this.myId });
    }
    this.minimapDots = dots;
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

  /**
   * 서버 state.segments 그대로 — PvP·직렬화·히트박스 디버그와 동일. (시간 보간 없음)
   */
  private segmentsForRender(id: string): Vec2[] {
    if (id === this.myId && this.predictedLocal?.alive) {
      return this.localVisualSegments.length > 0
        ? this.localVisualSegments
        : this.predictedSegmentsFromPath();
    }
    const pl = this.latest.get(id);
    if (!pl || !pl.alive) return pl?.segments ?? [];
    const smoothed = this.smoothedRemoteSegments.get(id);
    return smoothed && smoothed.length > 0 ? smoothed : pl.segments;
  }

  private updateRemoteInterpolation(dt: number): void {
    const k = Math.min(1, 0.22 * dt * 60);
    for (const [id, pl] of this.latest.entries()) {
      if (id === this.myId || !pl.alive) continue;
      const target = pl.segments;
      if (!target || target.length === 0) {
        this.smoothedRemoteSegments.delete(id);
        continue;
      }
      const cur = this.smoothedRemoteSegments.get(id);
      if (!cur || cur.length !== target.length) {
        this.smoothedRemoteSegments.set(
          id,
          target.map((s) => ({ ...s }))
        );
        continue;
      }
      for (let i = 0; i < target.length; i++) {
        cur[i].x = lerp(cur[i].x, target[i].x, k);
        cur[i].y = lerp(cur[i].y, target[i].y, k);
      }
    }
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
    const head = serverMe.segments[0] ?? { x: serverMe.x, y: serverMe.y };
    this.predictedLocal = {
      x: head.x,
      y: head.y,
      angle: serverMe.angle,
      path:
        serverMe.segments.length > 0
          ? serverMe.segments.map((s) => ({ ...s }))
          : [{ x: head.x, y: head.y }],
      segmentCount: Math.max(1, serverMe.segments.length || GC.INITIAL_SEGMENTS),
      score: serverMe.score,
      alive: !!serverMe.alive,
    };
    if (resetVisual || !this.localVisualPos) {
      this.localVisualPos = { x: head.x, y: head.y, angle: serverMe.angle };
      this.localVisualSegments =
        serverMe.segments.length > 0
          ? serverMe.segments.map((s) => ({ ...s }))
          : [{ x: head.x, y: head.y }];
      this.localVisualErrorOffset = { x: 0, y: 0 };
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
    this.recordPredictedPath();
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
    const k = Math.min(1, MultiplayerGame.LOCAL_VISUAL_LERP_PER_FRAME * dt * 60);
    this.localVisualErrorOffset.x *= Math.pow(MultiplayerGame.ERROR_OFFSET_DECAY, dt * 60);
    this.localVisualErrorOffset.y *= Math.pow(MultiplayerGame.ERROR_OFFSET_DECAY, dt * 60);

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

    const targetX = logicalX + this.localVisualErrorOffset.x;
    const targetY = logicalY + this.localVisualErrorOffset.y;
    this.localVisualPos.x = lerp(this.localVisualPos.x, targetX, k);
    this.localVisualPos.y = lerp(this.localVisualPos.y, targetY, k);
    this.localVisualPos.angle = lerpAngle(this.localVisualPos.angle, logicalA, k);

    let targetSegs: Vec2[];
    if (
      prev &&
      curr &&
      prev.segments.length > 0 &&
      prev.segments.length === curr.segments.length
    ) {
      targetSegs = prev.segments.map((s, i) => ({
        x: lerp(s.x, curr.segments[i].x, alpha),
        y: lerp(s.y, curr.segments[i].y, alpha),
      }));
    } else {
      targetSegs = this.predictedSegmentsFromPath();
    }
    if (this.localVisualSegments.length !== targetSegs.length) {
      this.localVisualSegments = targetSegs.map((s) => ({
        x: s.x + this.localVisualErrorOffset.x,
        y: s.y + this.localVisualErrorOffset.y,
      }));
      return;
    }
    for (let i = 0; i < targetSegs.length; i++) {
      const tx = targetSegs[i].x + this.localVisualErrorOffset.x;
      const ty = targetSegs[i].y + this.localVisualErrorOffset.y;
      this.localVisualSegments[i].x = lerp(this.localVisualSegments[i].x, tx, k);
      this.localVisualSegments[i].y = lerp(this.localVisualSegments[i].y, ty, k);
    }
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
      this.localVisualErrorOffset = { x: 0, y: 0 };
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
    if (ackState && serverMe.segments[0]) {
      const err = Math.hypot(ackState.x - serverMe.segments[0].x, ackState.y - serverMe.segments[0].y);
      const turningBonus =
        (ackPending?.turnMagnitude ?? 0) > MultiplayerGame.TURNING_THRESHOLD_RAD
          ? MultiplayerGame.TURNING_RECONCILE_BONUS_PX
          : 0;
      needRewind =
        err > MultiplayerGame.RECONCILE_ERROR_THRESHOLD_PX + turningBonus;
    }
    if (!ackState) {
      // RTT 지연/큐 제한으로 ACK 입력이 사라졌을 수 있으므로 성급한 강제 보정 방지.
      needRewind = false;
    }

    if (needRewind) {
      const prevVisualHead = this.localVisualPos
        ? { x: this.localVisualPos.x, y: this.localVisualPos.y }
        : null;
      this.initPredictedFromServer(serverMe, false);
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
      if (this.predictedLocal) {
        const lastPending = remaining.length > 0 ? remaining[remaining.length - 1] : null;
        if (
          lastPending &&
          lastPending.turnMagnitude > MultiplayerGame.TURNING_THRESHOLD_RAD
        ) {
          this.predictedLocal.angle = Math.atan2(lastPending.headingY, lastPending.headingX);
        }
      }
      if (this.predictedLocal && prevVisualHead) {
        this.localVisualErrorOffset.x = prevVisualHead.x - this.predictedLocal.x;
        this.localVisualErrorOffset.y = prevVisualHead.y - this.predictedLocal.y;
      }
      this.reconciledFlashUntilMs = performance.now() + MultiplayerGame.RECONCILED_FLASH_MS;
    } else {
      this.predictedLocal.score = serverMe.score;
      this.predictedLocal.segmentCount = Math.max(1, serverMe.segments.length);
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
    const head = me?.segments[0];
    if (head && me?.alive) {
      const k = Math.min(1, GC.CAMERA_LERP * dt * 60);
      const hx = this.mapHalfX();
      const hy = this.mapHalfY();
      const halfVw = this.halfWorldW();
      const halfVh = this.halfWorldH();
      const tx = Math.max(-hx + halfVw, Math.min(hx - halfVw, head.x));
      const ty = Math.max(-hy + halfVh, Math.min(hy - halfVh, head.y));
      this.cam.x = lerp(this.cam.x, tx, k);
      this.cam.y = lerp(this.cam.y, ty, k);
    }
    this.updateLocalVisualSmoothing(dt);
    this.updateRemoteInterpolation(dt);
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
    const pad = f.r * 3 + 48;
    const hw = this.halfWorldW() + pad;
    const hh = this.halfWorldH() + pad;
    return (
      f.x >= this.cam.x - hw &&
      f.x <= this.cam.x + hw &&
      f.y >= this.cam.y - hh &&
      f.y <= this.cam.y + hh
    );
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
      for (let i = segments.length - 1; i >= 0; i--) {
        const s = this.worldToScreen(segments[i]);
        const isHead = i === 0;
        const r = isHead ? hr : br;
        const t = i / Math.max(1, segments.length - 1);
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
    const head = me?.segments?.[0];
    const px = head ? Math.round(head.x) : 0;
    const py = head ? Math.round(head.y) : 0;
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
  /** 서버 PvP와 동일 원(최신 segments + headR/bodyR). 본인 청록 / 타인 주황 */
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
    if (now < this.reconciledFlashUntilMs) {
      const t = (this.reconciledFlashUntilMs - now) / MultiplayerGame.RECONCILED_FLASH_MS;
      ctx.save();
      ctx.font = "700 13px JetBrains Mono, ui-monospace, monospace";
      ctx.textAlign = "right";
      ctx.fillStyle = `rgba(255, 184, 108, ${0.45 + 0.45 * t})`;
      ctx.fillText(" RECONCILED ", this.viewW - 18, 26);
      ctx.restore();
    }
    ctx.restore();
  }

  draw(): void {
    const { ctx } = this;
    const now = performance.now();
    this.pruneStalePlayersFromLastState();
    ctx.fillStyle = "#06080d";
    ctx.fillRect(0, 0, this.viewW, this.viewH);
    this.drawGrid();
    this.drawBounds();

    for (const f of this.foods.values()) {
      this.drawFood(f);
    }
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
      this.drawSnakePlayer(
        segs,
        renderP.angle,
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
