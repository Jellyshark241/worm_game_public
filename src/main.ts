import "./style.css";
import { io, Socket } from "socket.io-client";
import { WormGame } from "./game";
import { MultiplayerGame, type AugmentChoice, type NetMovingPrey } from "./mpGame";

const canvas = document.getElementById("game") as HTMLCanvasElement;
const ctxRaw = canvas.getContext("2d");
if (!ctxRaw) throw new Error("2D context unavailable");
const ctx: CanvasRenderingContext2D = ctxRaw;

const scoreEl = document.getElementById("score") as HTMLParagraphElement;
const overlay = document.getElementById("overlay") as HTMLDivElement;
const finalScoreEl = document.getElementById("final-score") as HTMLParagraphElement;
const restartBtn = document.getElementById("restart") as HTMLButtonElement;
const hintEl = document.querySelector("#hint") as HTMLParagraphElement | null;
const adminPanel = document.getElementById("mp-admin-panel");
const botCountDisplay = document.getElementById("bot-count-display");
const adminToken =
  typeof import.meta.env.VITE_ADMIN_TOKEN === "string"
    ? import.meta.env.VITE_ADMIN_TOKEN.trim()
    : "";

const soloParam = new URLSearchParams(window.location.search).get("solo") === "1";

function setBotCountDisplay(n: number): void {
  if (botCountDisplay) botCountDisplay.textContent = String(Math.max(0, Math.floor(n)));
}

function setBotPanelMpVisible(show: boolean): void {
  adminPanel?.classList.toggle("hidden", !show);
}

type AnyGame = WormGame | MultiplayerGame;
type MpWelcomePayload = Parameters<MultiplayerGame["applyWelcome"]>[0];

let game: AnyGame | null = null;
let socket: Socket | null = null;
let mode: "solo" | "mp" = "solo";
let pingIntervalId: ReturnType<typeof setInterval> | null = null;
/** welcome이 connect/startMultiplayer보다 먼저 도착해도 미니맵·디버그가 반드시 초기화되도록 보관 */
let pendingWelcome: MpWelcomePayload | null = null;
let mpBotButtonsBound = false;

function clearPingInterval(): void {
  if (pingIntervalId != null) {
    clearInterval(pingIntervalId);
    pingIntervalId = null;
  }
}

function startPingLoop(s: Socket): void {
  clearPingInterval();
  pingIntervalId = setInterval(() => {
    if (!s.connected) return;
    const g = game;
    if (!(g instanceof MultiplayerGame)) return;
    const t0 = performance.now();
    s.emit("clientPing", () => {
      g.setDebugPing(Math.round(performance.now() - t0));
    });
  }, 1000);
}

const FAKE_LEADERBOARD = [
  { name: "NeonViper", base: 12400 },
  { name: "GridRunner", base: 9800 },
  { name: "Orbit_", base: 8420 },
  { name: "PulseWorm", base: 7100 },
  { name: "VoidSnack", base: 6200 },
];

function syncSize(): void {
  game?.resize(window.innerWidth, window.innerHeight);
}

function formatNum(n: number): string {
  return n.toLocaleString("ko-KR");
}

function updateLeaderboard(playerScore: number): void {
  const rows = FAKE_LEADERBOARD.map((p, i) => ({
    rank: i + 1,
    name: p.name,
    score: p.base + ((Date.now() / 120000) % 1) * 40,
  }));

  rows.push({
    rank: 0,
    name: "나 (You)",
    score: playerScore,
  });

  rows.sort((a, b) => b.score - a.score);

  const list = document.getElementById("leaderboard-list");
  if (!list) return;
  list.innerHTML = "";
  rows.slice(0, 6).forEach((row, idx) => {
    const li = document.createElement("li");
    li.className = row.name.includes("나") ? "you" : "";
    li.innerHTML = `<span class="lb-rank">${idx + 1}</span><span class="lb-name">${row.name}</span><span class="lb-pts">${formatNum(Math.floor(row.score))}</span>`;
    list.appendChild(li);
  });
}

function updateUI(): void {
  if (!game) return;
  const s = game.getScore();
  scoreEl.textContent = formatNum(s);
  updateLeaderboard(s);
  if (mode === "mp" && game instanceof MultiplayerGame) {
    setBotCountDisplay(game.getDisplayedBotCount());
  }
  if (game.isGameOver()) {
    overlay.classList.remove("hidden");
    finalScoreEl.textContent = `최종 점수: ${formatNum(s)}`;
  } else {
    overlay.classList.add("hidden");
  }
}

let lastFrameTime = performance.now();

function loop(now = performance.now()): void {
  const dt = Math.min(0.05, Math.max(0.001, (now - lastFrameTime) / 1000));
  lastFrameTime = now;

  if (game) {
    game.tick(dt);
    game.draw();
  } else {
    ctx.fillStyle = "#06080d";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = "rgba(230,237,244,0.5)";
    ctx.font = "16px system-ui";
    ctx.fillText("서버 연결 중… (실패 시 솔로로 전환)", 24, 40);
  }

  updateUI();
  requestAnimationFrame(loop);
}

window.addEventListener("resize", () => {
  syncSize();
});

window.addEventListener("mousemove", (e) => {
  game?.setMouse(e.clientX, e.clientY);
});

function setBoost(on: boolean): void {
  game?.setBoost(on);
}

canvas.addEventListener("mousedown", (e) => {
  if (e.button === 0) setBoost(true);
});

window.addEventListener("mouseup", (e) => {
  if (e.button === 0) setBoost(false);
});

window.addEventListener("blur", () => setBoost(false));

window.addEventListener("keydown", (e) => {
  if (e.key !== "h" && e.key !== "H") return;
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (game instanceof MultiplayerGame) {
    game.togglePvpHitboxOverlay();
    if (hintEl) {
      const on = game.getPvpHitboxOverlay();
      hintEl.textContent = on
        ? "멀티 · H = PvP 판정 원 끄기"
        : "멀티 · 좌측 Admin 패널 · H = PvP 판정 원 켜기 · ?hitbox=1";
    }
  }
});

restartBtn.addEventListener("click", () => {
  if (mode === "mp" && game instanceof MultiplayerGame) {
    game.requestRespawn();
  } else if (game instanceof WormGame) {
    game.reset();
  }
  updateUI();
});

function startSolo(): void {
  mode = "solo";
  setBotPanelMpVisible(false);
  pendingWelcome = null;
  clearPingInterval();
  socket?.disconnect();
  socket = null;
  game = new WormGame(canvas, ctx);
  if (hintEl) {
    hintEl.textContent =
      "솔로 · 마우스·부스트 · ?solo=1 명시 시 항상 오프라인 · 멀티는 서버 실행 후 접속";
  }
  syncSize();
  game.reset();
  updateUI();
}

function startMultiplayer(s: Socket): void {
  mode = "mp";
  setBotPanelMpVisible(true);
  game = new MultiplayerGame(canvas, ctx, s);
  if (pendingWelcome) {
    if (typeof pendingWelcome.botCount === "number") {
      setBotCountDisplay(pendingWelcome.botCount);
    }
    game.applyWelcome(pendingWelcome);
    pendingWelcome = null;
  }
  startPingLoop(s);
  if (hintEl) {
    hintEl.textContent =
      "멀티 · Admin 패널 · H = PvP 판정 원 표시 · URL ?hitbox=1 · 솔로는 ?solo=1";
  }
  syncSize();
  updateUI();
}

/**
 * 전역 `socket`과 동일한 인스턴스로 emit (연결 후 클릭 시점에 다시 읽음).
 */
function getMpSocketOrWarn(): Socket | null {
  const sk = socket;
  if (!sk?.connected) {
    window.alert(
      "서버에 연결되어 있지 않습니다.\n멀티플레이(3001 소켓 연결) 상태에서만 사용할 수 있습니다."
    );
    return null;
  }
  return sk;
}

function withAdminToken<T extends Record<string, unknown>>(payload: T): T {
  if (!adminToken) return payload;
  return { ...payload, adminToken };
}

/**
 * HTML에 봇 버튼이 있을 때 한 번만 리스너 등록 (emit은 항상 전역 socket 참조).
 */
function bindMpBotControlButtons(): void {
  if (mpBotButtonsBound) return;
  const minus = document.getElementById("bot-minus");
  const plus = document.getElementById("bot-plus");
  const clearAll = document.getElementById("bot-clear-all");
  const score100 = document.getElementById("admin-score-100");
  const score500 = document.getElementById("admin-score-500");
  const teleportBot = document.getElementById("admin-teleport-bot");
  const spawnDummy = document.getElementById("admin-spawn-dummy");
  const spawnMovingPrey = document.getElementById("admin-spawn-moving-prey");
  if (
    !minus ||
    !plus ||
    !clearAll ||
    !score100 ||
    !score500 ||
    !teleportBot ||
    !spawnDummy ||
    !spawnMovingPrey
  ) {
    console.warn("[Client] Admin 패널 DOM을 찾을 수 없습니다.");
    return;
  }
  mpBotButtonsBound = true;

  score100.addEventListener("click", () => {
    const sk = getMpSocketOrWarn();
    if (!sk) return;
    sk.emit("add_score", withAdminToken({ amount: 100 }));
  });
  score500.addEventListener("click", () => {
    const sk = getMpSocketOrWarn();
    if (!sk) return;
    sk.emit("add_score", withAdminToken({ amount: 500 }));
  });

  minus.addEventListener("click", () => {
    const sk = getMpSocketOrWarn();
    if (!sk) return;
    sk.emit("adjust_bots", withAdminToken({ change: -1 }));
  });
  plus.addEventListener("click", () => {
    const sk = getMpSocketOrWarn();
    if (!sk) return;
    sk.emit("adjust_bots", withAdminToken({ change: 1 }));
  });
  clearAll.addEventListener("click", () => {
    const sk = getMpSocketOrWarn();
    if (!sk) return;
    setBotCountDisplay(0);
    sk.emit("clear_all_bots", withAdminToken({}));
  });

  teleportBot.addEventListener("click", () => {
    const sk = getMpSocketOrWarn();
    if (!sk) return;
    sk.emit("teleport_to_bot", withAdminToken({}));
  });
  spawnDummy.addEventListener("click", () => {
    const sk = getMpSocketOrWarn();
    if (!sk) return;
    sk.emit("spawn_dummy", withAdminToken({}));
  });
  spawnMovingPrey.addEventListener("click", () => {
    const sk = getMpSocketOrWarn();
    if (!sk) return;
    sk.emit("spawn_moving_prey_admin", withAdminToken({}));
  });

  document.getElementById("socket-test-ping")?.addEventListener("click", () => {
    const sk = getMpSocketOrWarn();
    if (!sk) return;
    sk.emit("test_ping");
  });
}

if (soloParam) {
  startSolo();
  requestAnimationFrame(loop);
} else {
  const s = io(import.meta.env.VITE_SOCKET_URL || "http://localhost:3001", {
    transports: ["websocket", "polling"],
    reconnection: true,
    timeout: 4000,
  });
  socket = s;

  s.on("test_pong", () => {
    window.alert("서버 응답 확인!");
  });

  bindMpBotControlButtons();
  requestAnimationFrame(() => {
    if (!mpBotButtonsBound) {
      bindMpBotControlButtons();
    }
  });

  s.on("welcome", (data: MpWelcomePayload) => {
    if (typeof data.botCount === "number") {
      setBotCountDisplay(data.botCount);
    }
    if (game instanceof MultiplayerGame) {
      game.applyWelcome(data);
    } else {
      pendingWelcome = data;
    }
  });

  s.on("bot_count_update", (currentCount: unknown) => {
    if (typeof currentCount === "number" && Number.isFinite(currentCount)) {
      setBotCountDisplay(currentCount);
    }
  });

  s.on("remove_player", (botId: unknown) => {
    if (typeof botId !== "string" || !botId) return;
    if (game instanceof MultiplayerGame) {
      game.removePlayersByIds([botId]);
    }
  });

  s.on("state", (data: Parameters<MultiplayerGame["onState"]>[0]) => {
    if (game instanceof MultiplayerGame) game.onState(data);
  });

  s.on("movingPreyUpdate", (payload: NetMovingPrey[]) => {
    if (!Array.isArray(payload)) return;
    if (game instanceof MultiplayerGame) game.onMovingPreyUpdate(payload);
  });

  s.on("show_augments", (payload: { threshold: number; choices: AugmentChoice[] }) => {
    if (game instanceof MultiplayerGame) game.showAugmentChoice(payload);
  });

  s.on("augment_vfx", (payload: { playerId?: string }) => {
    if (typeof payload?.playerId !== "string" || !payload.playerId) return;
    if (game instanceof MultiplayerGame) {
      game.triggerAugmentVfxForPlayer(payload.playerId);
    }
  });

  s.on("youDied", (payload: { reason: string; score: number }) => {
    if (game instanceof MultiplayerGame) game.onYouDied(payload);
  });

  s.on("playerJoined", (p: { id: string; name: string }) => {
    console.log("[MP] 입장", p.name);
  });

  s.on("playerLeft", (p: { id: string }) => {
    console.log("[MP] 퇴장", p.id.slice(0, 8));
  });

  s.on("disconnect", () => {
    if (mode === "mp") {
      console.warn("[MP] 연결 종료");
    }
  });

  s.on("connect", () => {
    if (soloParam) return;
    socket = s;
    console.log(
      "[MP] 3001번 서버 연결 성공! socket.id=",
      s.id,
      "connected=",
      s.connected
    );
    startMultiplayer(s);
  });

  s.on("connect_error", () => {
    if (soloParam) return;
    console.warn("[MP] 서버 없음 → 솔로");
    startSolo();
  });

  setTimeout(() => {
    if (!game && !soloParam) {
      startSolo();
    }
  }, 5000);

  requestAnimationFrame(loop);
}
