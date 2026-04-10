import { GameConfig as GC } from "./gameConfig";

export interface Vec2 {
  x: number;
  y: number;
}

export interface Food {
  x: number;
  y: number;
  r: number;
  hue: number;
  sat: number;
  light: number;
  /** 부스트 트레일 전용: 섭취 시 추가 점수(없으면 일반 공식) */
  scoreValue?: number;
}

function dist(a: Vec2, b: Vec2): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

export class WormGame {
  private viewW = 0;
  private viewH = 0;
  private cam = { x: 0, y: 0 };
  private head = { x: 0, y: 0 };
  private path: Vec2[] = [];
  private angle = 0;
  private segmentCount: number = GC.INITIAL_SEGMENTS;
  private worldFoods: Food[] = [];
  private trailFoods: Food[] = [];
  private score = 0;
  private gameOver = false;
  private mouseCanvasX = 0;
  private mouseCanvasY = 0;
  private boostHeld = false;
  private boostDropTimeAcc = 0;
  private boostDropDistAcc = 0;
  /** 부스트 소모 대비 드랍 가치 풀 (소수 누적) */
  private boostFoodValueBank = 0;
  private foodRespawnAcc = 0;

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly ctx: CanvasRenderingContext2D
  ) {}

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

  setBoost(active: boolean): void {
    this.boostHeld = active;
  }

  private mapHalfX(): number {
    return GC.MAP_WIDTH * 0.5;
  }

  private mapHalfY(): number {
    return GC.MAP_HEIGHT * 0.5;
  }

  private mouseWorld(): Vec2 {
    return {
      x: this.cam.x + (this.mouseCanvasX - this.viewW / 2),
      y: this.cam.y + (this.mouseCanvasY - this.viewH / 2),
    };
  }

  private widthScale(): number {
    return 1 + Math.min(this.score / GC.WIDTH_SCORE_DIV, GC.MAX_WIDTH_BONUS);
  }

  private headRadius(): number {
    return GC.BASE_HEAD_R * this.widthScale();
  }

  private bodyRadius(): number {
    return GC.BASE_BODY_R * this.widthScale();
  }

  private segmentsFromPath(): Vec2[] {
    const out: Vec2[] = [];
    for (let i = 0; i < this.segmentCount; i++) {
      out.push(this.pointAlongPath(i * GC.SEGMENT_SPACING));
    }
    return out;
  }

  private pointAlongPath(distFromHead: number): Vec2 {
    if (this.path.length === 0) return { x: this.head.x, y: this.head.y };
    if (distFromHead <= 0) return { ...this.path[0] };

    let remaining = distFromHead;
    for (let i = 0; i < this.path.length - 1; i++) {
      const a = this.path[i];
      const b = this.path[i + 1];
      const len = dist(a, b);
      if (len < 1e-6) continue;
      if (remaining <= len) {
        const t = remaining / len;
        return {
          x: lerp(a.x, b.x, t),
          y: lerp(a.y, b.y, t),
        };
      }
      remaining -= len;
    }
    const last = this.path[this.path.length - 1];
    return { ...last };
  }

  private recordPath(): void {
    if (this.path.length === 0) {
      this.path.push({ x: this.head.x, y: this.head.y });
      return;
    }
    const d = dist(this.path[0], this.head);
    if (d > 0.35) {
      this.path.unshift({ x: this.head.x, y: this.head.y });
    } else {
      this.path[0] = { x: this.head.x, y: this.head.y };
    }

    const maxTrail =
      this.segmentCount * GC.SEGMENT_SPACING + GC.SEGMENT_SPACING * 24;
    let total = 0;
    for (let i = 0; i < this.path.length - 1; i++) {
      total += dist(this.path[i], this.path[i + 1]);
    }
    while (total > maxTrail && this.path.length > 3) {
      const removed = this.path.pop();
      if (!removed) break;
      total = 0;
      for (let i = 0; i < this.path.length - 1; i++) {
        total += dist(this.path[i], this.path[i + 1]);
      }
    }
  }

  private makeFoodAt(x: number, y: number): Food {
    return {
      x,
      y,
      r: 4 + Math.random() * 5,
      hue: Math.random() * 360,
      sat: 70 + Math.random() * 28,
      light: 52 + Math.random() * 18,
    };
  }

  /** 균일 분포용 난수 좌표 (가장자리 MAP_EDGE_MARGIN) */
  private randomWorldFood(): Food {
    const m = GC.MAP_EDGE_MARGIN;
    const hw = this.mapHalfX() - m;
    const hh = this.mapHalfY() - m;
    const x = (Math.random() * 2 - 1) * hw;
    const y = (Math.random() * 2 - 1) * hh;
    return this.makeFoodAt(x, y);
  }

  /**
   * 맵을 격자로 나눈 셀마다 약간의 지터로 배치해 큰 맵에서도 골고루 퍼지게 함.
   */
  private fillInitialWorldFoodsStratified(target: number): void {
    this.worldFoods = [];
    const cap = Math.min(target, GC.MAX_FOOD_COUNT);
    const m = GC.MAP_EDGE_MARGIN;
    const hw = this.mapHalfX() - m;
    const hh = this.mapHalfY() - m;
    const width = hw * 2;
    const height = hh * 2;
    const aspect = width / height;
    let cols = Math.max(1, Math.round(Math.sqrt(cap * aspect)));
    let rows = Math.max(1, Math.ceil(cap / cols));
    const cellW = width / cols;
    const cellH = height / rows;
    let placed = 0;
    for (let row = 0; row < rows && placed < cap; row++) {
      for (let col = 0; col < cols && placed < cap; col++) {
        const jx = (Math.random() - 0.5) * 0.85 * cellW;
        const jy = (Math.random() - 0.5) * 0.85 * cellH;
        const x = -hw + (col + 0.5) * cellW + jx;
        const y = -hh + (row + 0.5) * cellH + jy;
        this.worldFoods.push(this.makeFoodAt(x, y));
        placed++;
      }
    }
    while (this.worldFoods.length < cap) {
      this.worldFoods.push(this.randomWorldFood());
    }
  }

  reset(): void {
    this.gameOver = false;
    this.score = 0;
    this.segmentCount = GC.INITIAL_SEGMENTS;
    this.head = { x: 0, y: 0 };
    this.cam = { x: 0, y: 0 };
    this.angle = 0;
    this.path = [];
    for (let i = 0; i < 50; i++) {
      this.path.push({ x: -i * (GC.SEGMENT_SPACING * 0.45), y: 0 });
    }
    this.path[0] = { x: this.head.x, y: this.head.y };
    const initial = Math.min(
      GC.INITIAL_WORLD_FOOD_COUNT,
      GC.MAX_FOOD_COUNT
    );
    this.fillInitialWorldFoodsStratified(initial);
    this.trailFoods = [];
    this.boostDropTimeAcc = 0;
    this.boostDropDistAcc = 0;
    this.boostFoodValueBank = 0;
    this.foodRespawnAcc = 0;
  }

  getScore(): number {
    return Math.floor(this.score);
  }

  isGameOver(): boolean {
    return this.gameOver;
  }

  private updateAngle(dt: number): void {
    const mw = this.mouseWorld();
    const dx = mw.x - this.head.x;
    const dy = mw.y - this.head.y;
    const len = Math.hypot(dx, dy);
    if (len < GC.MOUSE_DEADZONE) return;
    const target = Math.atan2(dy, dx);
    let d = target - this.angle;
    while (d > Math.PI) d -= Math.PI * 2;
    while (d < -Math.PI) d += Math.PI * 2;
    this.angle += d * GC.TURN_SMOOTH * dt * 60;
  }

  private moveHead(speedPerSec: number, dt: number): void {
    const step = speedPerSec * dt;
    this.head.x += Math.cos(this.angle) * step;
    this.head.y += Math.sin(this.angle) * step;
  }

  /** 부스트 입력·최소 점수/길이 만족 시에만 소모·가속 적용 */
  private canUseBoost(): boolean {
    return (
      this.boostHeld &&
      !this.gameOver &&
      this.score > GC.MIN_BOOST_SCORE &&
      this.segmentCount >= GC.MIN_BOOST_SEGMENTS
    );
  }

  /** 드랍 루프용: 소모 후에도 최소 조건 유지 시에만 추가 스폰 */
  private canBoostAfterDrain(): boolean {
    return (
      this.boostHeld &&
      !this.gameOver &&
      this.score > GC.MIN_BOOST_SCORE &&
      this.segmentCount >= GC.MIN_BOOST_SEGMENTS
    );
  }

  private splitIntPool(totalInt: number, n: number): number[] {
    if (n <= 0) return [];
    const base = Math.floor(totalInt / n);
    let rem = totalInt - base * n;
    const out: number[] = [];
    for (let i = 0; i < n; i++) {
      out.push(base + (rem > 0 ? 1 : 0));
      if (rem > 0) rem--;
    }
    return out;
  }

  /**
   * 부스트: 소모(RATE×dt)와 가치 풀(RATE×dt×RATIO) 동기화, 드랍은 dt·거리 누적.
   */
  private resolveBoostAndSpeed(dt: number): number {
    const base = GC.BASE_SPEED_PER_SEC;

    if (!this.canUseBoost()) {
      this.boostDropTimeAcc = 0;
      this.boostDropDistAcc = 0;
      return base;
    }

    const speed = base * GC.BOOST_SPEED_MULT;
    const cost = GC.BOOST_SCORE_CONSUMPTION_RATE * dt;
    this.score = Math.max(0, this.score - cost);
    this.syncLengthToScore();
    this.boostFoodValueBank += cost * GC.BOOST_FOOD_VALUE_RATIO;

    this.boostDropTimeAcc += dt;
    this.boostDropDistAcc += speed * dt;

    let spawnCount = 0;
    while (
      this.canBoostAfterDrain() &&
      (this.boostDropTimeAcc >= GC.BOOST_DROP_INTERVAL ||
        this.boostDropDistAcc >= GC.BOOST_DROP_DISTANCE)
    ) {
      const tDue = this.boostDropTimeAcc >= GC.BOOST_DROP_INTERVAL;
      const dDue = this.boostDropDistAcc >= GC.BOOST_DROP_DISTANCE;
      if (!tDue && !dDue) break;

      spawnCount++;
      if (tDue) this.boostDropTimeAcc -= GC.BOOST_DROP_INTERVAL;
      if (dDue) this.boostDropDistAcc -= GC.BOOST_DROP_DISTANCE;
    }

    if (spawnCount > 0) {
      const pool = this.boostFoodValueBank;
      this.boostFoodValueBank = 0;
      const intTotal = Math.floor(pool);
      this.boostFoodValueBank += pool - intTotal;

      const parts = this.splitIntPool(intTotal, spawnCount);
      for (const w of parts) {
        this.spawnTrailCrumb(w);
      }
    }

    return speed;
  }

  private syncLengthToScore(): void {
    const fromScore =
      GC.INITIAL_SEGMENTS + Math.floor(this.score / GC.SCORE_PER_GROW);
    this.segmentCount = Math.max(GC.INITIAL_SEGMENTS, fromScore);
  }

  private spawnTrailCrumb(scoreValue: number): void {
    const body = this.segmentsFromPath();
    const n = body.length;
    if (n < 2) return;

    const tail = body[n - 1];
    const prev = body[n - 2];
    let bx = tail.x - prev.x;
    let by = tail.y - prev.y;
    const bl = Math.hypot(bx, by);
    if (bl > 1e-6) {
      bx /= bl;
      by /= bl;
    } else {
      bx = -Math.cos(this.angle);
      by = -Math.sin(this.angle);
    }

    const back = GC.BOOST_TAIL_SPAWN_OFFSET;
    const jitter = 5;
    this.trailFoods.push({
      x: tail.x + bx * back + (Math.random() - 0.5) * jitter,
      y: tail.y + by * back + (Math.random() - 0.5) * jitter,
      r: GC.TRAIL_FOOD_R_MIN + Math.random() * GC.TRAIL_FOOD_R_JITTER,
      hue: 160 + Math.random() * 80,
      sat: 85,
      light: 62,
      scoreValue,
    });

    while (this.trailFoods.length > GC.MAX_TRAIL_FOODS) {
      this.trailFoods.shift();
    }
  }

  /**
   * 거리 기반 인력: (1 - d/R)² — 멀수록 약하고 가까울수록 강함. 순간이동 방지 캡.
   */
  private applyMagnet(dt: number): void {
    const R = GC.MAGNET_RADIUS;
    const R2 = R * R;
    const pickup = GC.MAGNET_PICKUP_DISTANCE;

    const pullOne = (f: Food): void => {
      if (f.scoreValue !== undefined) return;

      const dx = this.head.x - f.x;
      const dy = this.head.y - f.y;
      const d2 = dx * dx + dy * dy;
      if (d2 >= R2 || d2 < 1e-8) return;

      const d = Math.sqrt(d2);
      if (d <= pickup) return;

      const nx = dx / d;
      const ny = dy / d;
      const edge = 1 - d / R;
      const falloff = edge * edge;
      let step = GC.MAGNET_STRENGTH * falloff * dt;
      const room = d - pickup;
      step = Math.min(step, room * 0.75, d * 0.45);
      if (step <= 0) return;
      f.x += nx * step;
      f.y += ny * step;
    };

    const w = this.worldFoods;
    for (let i = 0; i < w.length; i++) pullOne(w[i]);
    const t = this.trailFoods;
    for (let i = 0; i < t.length; i++) pullOne(t[i]);
  }

  private eatFood(): void {
    const hr = this.headRadius();
    const R = GC.MAGNET_RADIUS;
    const magnetEat = GC.MAGNET_PICKUP_DISTANCE;

    for (let i = 0; i < this.worldFoods.length; i++) {
      const f = this.worldFoods[i];
      const d = dist(this.head, f);
      const inMagnet = d < R;
      const eat =
        (inMagnet && d <= magnetEat) || (!inMagnet && d < hr + f.r);
      if (eat) {
        const gain = 8 + Math.round(f.r * 1.2);
        this.score += gain;
        this.syncLengthToScore();
        this.worldFoods[i] = this.randomWorldFood();
      }
    }

    for (let i = this.trailFoods.length - 1; i >= 0; i--) {
      const f = this.trailFoods[i];
      const d = dist(this.head, f);
      const inMagnet = d < R;
      const boostFood = f.scoreValue !== undefined;
      const eatBoost =
        boostFood &&
        d < hr + f.r + GC.MAGNET_PICKUP_DISTANCE * 0.35;
      const eatNormal =
        (inMagnet && d <= magnetEat && !boostFood) ||
        (!inMagnet && d < hr + f.r);
      if (eatBoost || eatNormal) {
        const gain =
          f.scoreValue !== undefined
            ? Math.max(0, Math.round(f.scoreValue))
            : 6 + Math.round(f.r * 1.4);
        this.score += gain;
        this.syncLengthToScore();
        this.trailFoods.splice(i, 1);
      }
    }
  }

  private outOfBounds(): boolean {
    const m = this.headRadius() + 2;
    const hx = this.mapHalfX();
    const hy = this.mapHalfY();
    return (
      this.head.x <= -hx + m ||
      this.head.x >= hx - m ||
      this.head.y <= -hy + m ||
      this.head.y >= hy - m
    );
  }

  private updateCamera(dt: number): void {
    const k = Math.min(1, GC.CAMERA_LERP * dt * 60);
    const hx = this.mapHalfX();
    const hy = this.mapHalfY();
    const halfVw = this.viewW * 0.5;
    const halfVh = this.viewH * 0.5;
    const tx = Math.max(-hx + halfVw, Math.min(hx - halfVw, this.head.x));
    const ty = Math.max(-hy + halfVh, Math.min(hy - halfVh, this.head.y));
    this.cam.x = lerp(this.cam.x, tx, k);
    this.cam.y = lerp(this.cam.y, ty, k);
  }

  /** 월드 먹이가 MIN 미만이면 FOOD_RESPAWN_RATE에 따라 배치마다 소량 생성 */
  private updateWorldFoodRespawn(dt: number): void {
    const n = this.worldFoods.length;
    if (n >= GC.MIN_FOOD_COUNT) {
      this.foodRespawnAcc = Math.min(
        this.foodRespawnAcc,
        GC.FOOD_RESPAWN_RATE.intervalSec
      );
      return;
    }

    this.foodRespawnAcc += dt;
    const { intervalSec, batchSize } = GC.FOOD_RESPAWN_RATE;

    while (
      this.foodRespawnAcc >= intervalSec &&
      this.worldFoods.length < GC.MIN_FOOD_COUNT
    ) {
      this.foodRespawnAcc -= intervalSec;
      const c = this.worldFoods.length;
      const toMin = GC.MIN_FOOD_COUNT - c;
      const room = GC.MAX_FOOD_COUNT - c;
      const add = Math.min(batchSize, toMin, room);
      if (add <= 0) break;
      for (let i = 0; i < add; i++) {
        this.worldFoods.push(this.randomWorldFood());
      }
    }
  }

  tick(dt: number): void {
    if (this.gameOver) return;

    const speed = this.resolveBoostAndSpeed(dt);
    this.updateAngle(dt);
    this.moveHead(speed, dt);
    this.recordPath();
    this.applyMagnet(dt);
    this.eatFood();
    this.updateWorldFoodRespawn(dt);
    this.updateCamera(dt);

    if (this.worldFoods.length > GC.MAX_FOOD_COUNT) {
      this.worldFoods.length = GC.MAX_FOOD_COUNT;
    }

    if (this.outOfBounds()) {
      this.gameOver = true;
    }
  }

  private worldToScreen(p: Vec2): Vec2 {
    return {
      x: this.viewW / 2 + (p.x - this.cam.x),
      y: this.viewH / 2 + (p.y - this.cam.y),
    };
  }

  private drawGrid(): void {
    const { ctx } = this;
    const left = this.cam.x - this.viewW / 2;
    const top = this.cam.y - this.viewH / 2;
    const right = left + this.viewW;
    const bottom = top + this.viewH;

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
    ctx.lineJoin = "miter";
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

  /** 월드 공간 기준 뷰포트 컬링 (worldToScreen 전 검사) */
  private isWorldFoodOnScreen(f: Food): boolean {
    const pad = f.r * 3 + 48;
    const halfW = this.viewW * 0.5 + pad;
    const halfH = this.viewH * 0.5 + pad;
    return (
      f.x >= this.cam.x - halfW &&
      f.x <= this.cam.x + halfW &&
      f.y >= this.cam.y - halfH &&
      f.y <= this.cam.y + halfH
    );
  }

  private drawOneFood(f: Food): void {
    const { ctx } = this;
    if (!this.isWorldFoodOnScreen(f)) return;

    const s = this.worldToScreen(f);
    if (
      s.x < -f.r * 4 ||
      s.x > this.viewW + f.r * 4 ||
      s.y < -f.r * 4 ||
      s.y > this.viewH + f.r * 4
    ) {
      return;
    }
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

  private drawFoods(): void {
    for (const f of this.worldFoods) this.drawOneFood(f);
    for (const f of this.trailFoods) this.drawOneFood(f);
  }

  private drawSnake(): void {
    const { ctx } = this;
    const body = this.segmentsFromPath();
    const hr = this.headRadius();
    const br = this.bodyRadius();

    const drawLayer = (neon: boolean): void => {
      for (let i = body.length - 1; i >= 0; i--) {
        const s = this.worldToScreen(body[i]);
        const isHead = i === 0;
        const r = isHead ? hr : br;
        const t = i / Math.max(1, body.length - 1);
        const hue = 138 + t * 42;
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
    drawLayer(false);
    ctx.restore();

    ctx.save();
    drawLayer(true);
    ctx.restore();

    ctx.globalCompositeOperation = "source-over";
    ctx.shadowBlur = 0;

    const hs = this.worldToScreen(body[0]);
    this.drawEyes(hs.x, hs.y, hr);
  }

  private drawEyes(cx: number, cy: number, headR: number): void {
    const { ctx } = this;
    const perp = this.angle + Math.PI / 2;
    const spread = headR * 0.42;
    const forward = headR * 0.28;
    const ex = Math.cos(this.angle) * forward;
    const ey = Math.sin(this.angle) * forward;
    const px = Math.cos(perp) * spread;
    const py = Math.sin(perp) * spread;

    const whites = [
      { x: cx + ex + px, y: cy + ey + py },
      { x: cx + ex - px, y: cy + ey - py },
    ];

    for (const w of whites) {
      ctx.save();
      ctx.globalCompositeOperation = "lighter";
      ctx.shadowBlur = 8;
      ctx.shadowColor = "rgba(255,255,255,0.8)";
      ctx.fillStyle = "rgba(255,255,255,0.95)";
      ctx.beginPath();
      ctx.arc(w.x, w.y, headR * 0.22, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();

      const pup = 2.2;
      const px2 = w.x + Math.cos(this.angle) * pup;
      const py2 = w.y + Math.sin(this.angle) * pup;
      ctx.fillStyle = "rgba(12, 16, 22, 0.92)";
      ctx.beginPath();
      ctx.arc(px2, py2, headR * 0.1, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  draw(): void {
    const { ctx } = this;
    ctx.fillStyle = "#06080d";
    ctx.fillRect(0, 0, this.viewW, this.viewH);

    this.drawGrid();
    this.drawBounds();
    this.drawFoods();
    this.drawSnake();
  }
}
