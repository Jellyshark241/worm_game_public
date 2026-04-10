/**
 * 게임 밸런스 — 수치만 바꿔서 테스트
 */
export const GameConfig = {
  /** 월드 맵 전체 너비·높이 (px). 원점은 맵 중심, 범위 ±크기/2 */
  MAP_WIDTH: 22000,
  MAP_HEIGHT: 22000,

  /** 월드에 둘 월드 먹이 상한(트레일 제외) */
  MAX_FOOD_COUNT: 3200,

  /** 이 개수 미만이면 리젠 루틴으로 보충 시작 */
  MIN_FOOD_COUNT: 2200,

  /**
   * 월드 먹이 리젠 속도: intervalSec마다 batchSize개 이하로 보충 시도
   */
  FOOD_RESPAWN_RATE: {
    intervalSec: 0.14,
    batchSize: 32,
  },

  /** 게임 시작 시 월드 먹이 개수 (맵 비례, MAX 이하) */
  INITIAL_WORLD_FOOD_COUNT: 2800,

  /** 머리 중심 기준 자석 감지 반경 (월드 px) */
  MAGNET_RADIUS: 100,

  /**
   * 자석 기본 흡입 강도 (월드 px/s 상한에 가깝게 스케일).
   * 실제 힘 = STRENGTH × (1 - d/R)² → 가까울수록 강함
   */
  MAGNET_STRENGTH: 300,

  /** 머리·먹이 중심 거리 이하이면 섭취(자석 끌림 후) */
  MAGNET_PICKUP_DISTANCE: 10,

  /** 부스트 중 트레일 먹이 생성 최소 간격 (초, 델타 누적) */
  BOOST_DROP_INTERVAL: 0.11,

  /** 부스트 중 이동 거리 누적로 추가 스폰 (월드 px, 간격 보조) */
  BOOST_DROP_DISTANCE: 22,

  /**
   * 부스트 중 초당 점수 소모량 (월드 시간 기준, dt 곱함).
   * 생성 먹이 가치 합 ≈ 소모 × BOOST_FOOD_VALUE_RATIO 이므로 반드시 소모가 더 큼.
   */
  BOOST_SCORE_CONSUMPTION_RATE: 24,

  /**
   * 부스트로 소모된 점수 대비, 같은 구간에서 드랍되는 먹이의 점수 가치 합 비율.
   * 0.6 → 점수 10 소모 시 먹이 합계 가치 약 6
   */
  BOOST_FOOD_VALUE_RATIO: 0.6,

  /** 이 점수 이하이면 부스트 미적용·점수 소모 없음 (안전, > 로 검사) */
  MIN_BOOST_SCORE: 30,

  /** 이 마디 수 미만이면 부스트 미적용 */
  MIN_BOOST_SEGMENTS: 14,

  /** 꼬리 끝에서 더 뒤로 밀어 스폰 (머리·자석 즉시 흡수 완화, 월드 px) */
  BOOST_TAIL_SPAWN_OFFSET: 20,

  /** 부스트 시 속도 배율 */
  BOOST_SPEED_MULT: 1.72,

  // --- 월드 / 이동 (한 파일에서 조절 가능) ---
  /** 기본 이동 (월드 px/s). 예: 3.8*60 ≈ 228에서 상향 */
  BASE_SPEED_PER_SEC: 5.15 * 60,
  GRID_STEP: 56,
  TURN_SMOOTH: 0.14,
  MOUSE_DEADZONE: 48,
  SEGMENT_SPACING: 9,
  INITIAL_SEGMENTS: 14,
  SCORE_PER_GROW: 45,
  BASE_HEAD_R: 11,
  BASE_BODY_R: 9,
  WIDTH_SCORE_DIV: 700,
  MAX_WIDTH_BONUS: 0.28,
  CAMERA_LERP: 0.11,
  MAX_TRAIL_FOODS: 240,
  TRAIL_FOOD_R_MIN: 3.2,
  TRAIL_FOOD_R_JITTER: 1.5,

  /** 맵 가장자리에서 먹이·충돌 여백 */
  MAP_EDGE_MARGIN: 100,
} as const;
