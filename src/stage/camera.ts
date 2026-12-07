// カメラの状態。カメラは常に原点にあり、「ボイジャーからのずれ(offset)」と「向き」と「視野」だけを持つ。
// ボイジャーの視界は offset = 0。引きの眺めは、太陽とボイジャーの中点を見下ろす位置へのずれ。
import type { Ephemeris } from '../lib/ephemeris';
import { AU_KM } from '../lib/ephemeris/types';
import { autoLook, type LookTarget, type SceneId } from '../lib/scenes';
import type { ViewId } from '../lib/store';
import { FOV_BASE_DEG } from '../lib/zoom';
import { lookDirection } from './look';
import {
  DEG,
  add,
  azElFromDir,
  clamp,
  cross,
  dirFromAzEl,
  easeInOut,
  length,
  lerp,
  normalize,
  scale,
  slerp,
  smoothstep,
  wrapAngle,
  type Vec3,
} from './math';

/** 向きを動かす時間(秒) */
export const LOOK_SECONDS = 0.8;
/** 自動で見どころへ向き直る時の長さ(再生中なので、ゆっくり) */
export const AUTO_LOOK_SECONDS = 1.5;
/** 視点を切り替える時間(秒) */
export const VIEW_SECONDS = 1.6;
/** 引きの眺めと本体の視点の間の切り替え(向き直る・寄る・回り込む)の時間(秒) */
export const CRAFT_VIEW_SECONDS = 3.2;
/** 本体の視点へ寄る動きのうち、最初にボイジャーへ向き直る割合 */
const APPROACH_TURN = 0.25;
/** 寄る動きのうち、機体のまわりを回り込み始める所(寄る部分の中の割合) */
const APPROACH_ORBIT_FROM = 0.7;

/**
 * 寄る・引く間の距離の進み方。距離の桁(log10)ごとに同じ速さで進むと、ボイジャーの光点が本体に入れ替わる
 * 区間(機体から数百 m〜2 km ほど。craftMath の HANDOFF_*)が一瞬で過ぎる。その区間の桁にだけ時間を多く配る。
 * 重みは、本体の視点の距離から HANDOFF_CENTER 桁上を中心に、幅 HANDOFF_WIDTH 桁の山(高さ HANDOFF_WEIGHT)
 */
const HANDOFF_WEIGHT = 6;
const HANDOFF_CENTER = 1.4;
const HANDOFF_WIDTH = 0.7;

/** 誤差関数の近似(Abramowitz-Stegun 7.1.26。誤差 1.5e-7) */
function erf(x: number): number {
  const s = Math.sign(x);
  const a = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * a);
  const y = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-a * a);
  return s * y;
}

/** 本体の視点の距離から x 桁上までの「進み方の長さ」(重みの積分) */
function handoffWeighted(x: number): number {
  const k = (HANDOFF_WEIGHT * HANDOFF_WIDTH * Math.sqrt(Math.PI)) / 2;
  return x + k * (erf((x - HANDOFF_CENTER) / HANDOFF_WIDTH) - erf(-HANDOFF_CENTER / HANDOFF_WIDTH));
}

/**
 * 寄る途中の距離。l0 から l1 へ、e(0〜1。緩急をつけた進み)に合わせて、入れ替わりの区間をゆっくり通る。
 * l1 より遠い所から寄る時だけ使う(l0 <= l1 の時は桁で等分)
 */
export function approachLength(l0: number, l1: number, e: number): number {
  const total = Math.log10(l0 / l1);
  if (!(total > 0)) return Math.exp(lerp(Math.log(l0), Math.log(l1), e));
  const target = handoffWeighted(total) * (1 - e);
  let lo = 0;
  let hi = total;
  for (let i = 0; i < 48; i++) {
    const mid = (lo + hi) / 2;
    if (handoffWeighted(mid) < target) lo = mid;
    else hi = mid;
  }
  return l1 * Math.pow(10, (lo + hi) / 2);
}

export const OVERVIEW_FOV = 45;
/** 引きの眺めの既定の向き */
const OVERVIEW_EL = 28 * DEG;
const OVERVIEW_AZ = 70 * DEG;
const OVERVIEW_EL_MIN = 5 * DEG;
const OVERVIEW_EL_MAX = 85 * DEG;
export const ZOOM_MIN = 0.2;
export const ZOOM_MAX = 5;
/** 視点の切り替えで、ずれが 0 の端から始める(終える)時に使う最小の長さ(km) */
const OFFSET_FLOOR_KM = 1e4;
/** ボイジャーの視界で仰角を止める限度(真上・真下では上の向きが定まらない) */
const EL_LIMIT = 89 * DEG;

export interface CameraPose {
  /** ボイジャーからのカメラのずれ km(倍精度) */
  offset: Vec3;
  /** 向いている方向(単位ベクトル) */
  forward: Vec3;
  /** 画面の短い辺の視野(度) */
  fov: number;
}

/** 引きの眺めのカメラまでの距離 km。ボイジャーが遠ざかると自動で引く。zoom は利用者の拡大率 */
export function overviewDistance(voyagerFromSunKm: number, zoom: number): number {
  return Math.max(5 * AU_KM, voyagerFromSunKm * 1.6) * zoom;
}

/**
 * 引きの眺めのカメラ。注視点は太陽とボイジャーの中点。
 * az は「ボイジャーの方向(黄道面に落としたもの)」からの横回り(ラジアン)、el は黄道面からの仰角。
 */
export function overviewPose(
  voyagerFromSun: Vec3,
  az: number,
  el: number,
  zoom: number,
): CameraPose {
  const base = Math.atan2(voyagerFromSun[1], voyagerFromSun[0]);
  const dir = dirFromAzEl(base + az, el);
  const dist = overviewDistance(length(voyagerFromSun), zoom);
  // カメラの位置(太陽中心) = 中点 + 向き × 距離。ボイジャー中心にすると offset = カメラ − ボイジャー
  const offset = add(scale(voyagerFromSun, -0.5), scale(dir, dist));
  return { offset, forward: scale(dir, -1), fov: OVERVIEW_FOV };
}

/** 2 つの姿勢の間を s(0〜1)で移す。ずれの長さは対数で、向きは球面で、視野は線形で補間する */
export function blendPose(from: CameraPose, to: CameraPose, s: number): CameraPose {
  const l0 = length(from.offset);
  const l1 = length(to.offset);
  // ずれが 0 の端は、向きが無いのでもう一方の向きを借りる(両方 0 なら 0 のまま)
  const d1 = l1 > 0 ? scale(to.offset, 1 / l1) : null;
  const d0 = l0 > 0 ? scale(from.offset, 1 / l0) : null;
  let offset: Vec3 = [0, 0, 0];
  if (d0 || d1) {
    const dir = slerp(d0 ?? d1!, d1 ?? d0!, s);
    // 下限の長さは、0 でない側の長さの半分を超えない(本体の視点は数十 m のずれなので、1 万 km へ膨らませない)
    const nonzero = [l0, l1].filter((l) => l > 0);
    const floor = Math.min(OFFSET_FLOOR_KM, ...nonzero.map((l) => l * 0.5));
    const len = Math.exp(lerp(Math.log(Math.max(l0, floor)), Math.log(Math.max(l1, floor)), s));
    // 0 の端へ向かう/から出る時は、下限の長さから滑らかに 0 へつなぐ
    let k = 1;
    if (l0 === 0) k *= smoothstep(0, 0.2, s);
    if (l1 === 0) k *= 1 - smoothstep(0.8, 1, s);
    offset = scale(dir, len * k);
  }
  return { offset, forward: slerp(from.forward, to.forward, s), fov: lerp(from.fov, to.fov, s) };
}

/**
 * 引きの眺め(from)から本体の視点(to)へ寄る姿勢。s は 0〜1(線形。中で緩急をつける)。
 * 1) その場でボイジャーの方へ向き直る、2) ボイジャーを画面の中央に置いたまま、まっすぐ寄る、
 * 3) 寄り切る前に、機体のまわりを回り込んで本体の視点の構図へ。2) と 3) の間、向きは常にボイジャーを向く
 * (途中で振れないので、どこへ寄っているかを見失わない)。逆向き(本体の視点から引く)は approachPose(to, from, 1 - s)
 */
export function approachPose(from: CameraPose, to: CameraPose, s: number): CameraPose {
  const l0 = length(from.offset);
  const l1 = length(to.offset);
  if (!(l0 > 0) || !(l1 > 0)) return blendPose(from, to, easeInOut(s));
  const d0 = scale(from.offset, 1 / l0);
  const d1 = scale(to.offset, 1 / l1);
  const aim: Vec3 = scale(d0, -1);
  if (s < APPROACH_TURN) {
    return { offset: [...from.offset], forward: slerp(from.forward, aim, easeInOut(s / APPROACH_TURN)), fov: from.fov };
  }
  const u = (s - APPROACH_TURN) / (1 - APPROACH_TURN);
  const len = approachLength(l0, l1, easeInOut(u));
  const dir = slerp(d0, d1, smoothstep(APPROACH_ORBIT_FROM, 1, u));
  return { offset: scale(dir, len), forward: scale(dir, -1), fov: lerp(from.fov, to.fov, smoothstep(0, 1, u)) };
}

/** 画面の向き(右・上・前)。上は常に +z */
export interface Basis {
  right: Vec3;
  up: Vec3;
  forward: Vec3;
}

export function basisFromForward(forward: Vec3): Basis {
  const f = normalize(forward);
  const right = normalize(cross(f, [0, 0, 1]));
  const up = cross(right, f);
  return { right, up, forward: f };
}

/** 短い辺の視野(度)から、縦の視野(度)。縦長の画面では縦のほうが長い辺になる */
export function verticalFovDeg(fovShortDeg: number, aspect: number): number {
  if (aspect >= 1) return fovShortDeg;
  return (2 * Math.atan(Math.tan((fovShortDeg * DEG) / 2) / aspect)) / DEG;
}

/** カメラの状態を持ち、毎フレームの姿勢を作る */
export class CameraRig {
  private eph: Ephemeris;
  /** ボイジャーの視界の向き(単位ベクトル) */
  private dir: Vec3 = [1, 0, 0];
  /** 追っている相手。見回している間は null */
  private follow: LookTarget | null = 'sun';
  /**
   * 向きの決め方。'auto' は時刻ごとの見どころ(autoLook)、'target' は「向く」や名場面で決まった相手、
   * 'free' は利用者が見回した後(次に名場面の範囲へ入ると 'auto' に戻る)
   */
  private mode: 'auto' | 'target' | 'free' = 'auto';
  /** 前のコマでいた名場面の範囲(範囲の外は null)。範囲に入った瞬間を見つけるため */
  private lastWindow: SceneId | null = null;
  private reducedMotion: () => boolean;
  private lookAnim: { startDir: Vec3; startMs: number; seconds: number } | null = null;

  private ovAz = OVERVIEW_AZ;
  private ovEl = OVERVIEW_EL;
  private ovZoom = 1;

  private trans: { from: CameraPose; startMs: number; seconds: number; kind: 'blend' | 'approach' | 'retreat' } | null = null;
  private lastPose: CameraPose | null = null;

  constructor(eph: Ephemeris, options: { reducedMotion?: () => boolean } = {}) {
    this.eph = eph;
    this.reducedMotion = options.reducedMotion ?? (() => false);
  }

  /** 動きの途中か(途中の間は毎フレーム描き直す) */
  get animating(): boolean {
    return this.lookAnim !== null || this.trans !== null;
  }

  /** 視点を切り替えている途中か(縮尺の物差しは、切り替えが終わるまで出さない) */
  get transitioning(): boolean {
    return this.trans !== null;
  }

  /** 本体の視点から引きの眺めへ引いている途中か(機体は、引いて小さくなるまで描き続ける) */
  get retreatingFromCraft(): boolean {
    return this.trans?.kind === 'retreat';
  }

  get followTarget(): LookTarget | null {
    return this.follow;
  }

  /** 最初からやり直す時。引きの眺めの方位・仰角・距離と、ボイジャーの視界の向き(太陽)を開いた直後に戻す。切り替えの動きもやめる */
  reset(et: number): void {
    this.ovAz = OVERVIEW_AZ;
    this.ovEl = OVERVIEW_EL;
    this.ovZoom = 1;
    // 視点の切り替えの動きは挟まず、開いた直後の姿勢からすぐ始める
    this.trans = null;
    this.initLook(null, et);
  }

  /** 最初の向き(動かさず、すぐ合わせる)。相手が無ければ自動(その時刻の見どころ) */
  initLook(target: LookTarget | null, et: number): void {
    const auto = autoLook(et);
    this.mode = target ? 'target' : 'auto';
    this.lastWindow = auto.scene;
    this.aim(target ?? auto.target, et, 0, false);
  }

  /** 「向く」が押された。animate なら約 0.8 秒で向きを動かす。視野(倍率)は変えない(第6段階で自動の望遠をやめた) */
  look(target: LookTarget, et: number, nowMs: number, animate: boolean, seconds: number = LOOK_SECONDS): void {
    this.mode = 'target';
    this.aim(target, et, nowMs, animate, seconds);
  }

  /** 名場面の範囲を出て、決まった相手を追うのをやめた。次のコマから自動(その時刻の見どころ)へ、ゆっくり向き直る */
  resumeAuto(): void {
    if (this.mode === 'target') this.mode = 'auto';
  }

  private aim(target: LookTarget, et: number, nowMs: number, animate: boolean, seconds: number = LOOK_SECONDS): void {
    this.follow = target;
    if (animate) {
      this.lookAnim = { startDir: [...this.dir], startMs: nowMs, seconds };
    } else {
      this.lookAnim = null;
      lookDirection(target, this.eph, et, this.dir);
    }
  }

  /**
   * 視点を切り替える。いまの姿勢から、移った先の姿勢へ。
   * 引きの眺めと本体の視点の間は、ボイジャーを中央に置いたまま寄る・引く(約 3.2 秒)。ほかは約 1.6 秒で補間する
   */
  switchView(fromView: ViewId, toView: ViewId, animate: boolean): void {
    if (animate && this.lastPose) {
      const kind =
        fromView === 'overview' && toView === 'craft' ? 'approach' : fromView === 'craft' && toView === 'overview' ? 'retreat' : 'blend';
      this.trans = { from: this.lastPose, startMs: -1, seconds: kind === 'blend' ? VIEW_SECONDS : CRAFT_VIEW_SECONDS, kind };
    } else {
      this.trans = null;
    }
  }

  /** ボイジャーの視界でドラッグした。1px あたり 視野 ÷ 短い辺 の角度だけ見回す。fovDeg はいまの短い辺の視野 */
  dragVoyager(dx: number, dy: number, shortSidePx: number, fovDeg: number): void {
    // 見回し始めたら、追う動きは止める(次に名場面の範囲へ入るまで)
    this.mode = 'free';
    this.follow = null;
    this.lookAnim = null;
    const k = (fovDeg * DEG) / shortSidePx;
    const { az, el } = azElFromDir(this.dir);
    // 星が指に付いてくる向き: 右へ引くと、見ている方向は左(方位は増える)、下へ引くと上を向く
    dirFromAzEl(az + dx * k, clamp(el + dy * k, -EL_LIMIT, EL_LIMIT), this.dir);
  }

  /** 引きの眺めでドラッグした。方位と仰角を回す */
  dragOverview(dx: number, dy: number): void {
    this.ovAz = wrapAngle(this.ovAz - dx * 0.4 * DEG);
    this.ovEl = clamp(this.ovEl + dy * 0.4 * DEG, OVERVIEW_EL_MIN, OVERVIEW_EL_MAX);
  }

  /** 引きの眺めのホイールとピンチ。factor が 1 より大きいと遠ざかる。ボイジャーの視界と本体の視点の拡大は状態(store.zoomBy)が持つ */
  zoomOverview(factor: number): void {
    this.ovZoom = clamp(this.ovZoom * factor, ZOOM_MIN, ZOOM_MAX);
  }

  /**
   * 今のフレームの姿勢。voyagerFromSun はボイジャーの太陽中心の位置。
   * voyagerFov はボイジャーの視界の短い辺の視野(倍率から。src/lib/zoom.ts)、craftPose は本体の視点の姿勢(本体の視点の時だけ)
   */
  update(
    nowMs: number,
    view: ViewId,
    et: number,
    voyagerFromSun: Vec3,
    voyagerFov: number = FOV_BASE_DEG,
    craftPose: CameraPose | null = null,
  ): CameraPose {
    this.updateVoyager(nowMs, et, view);
    let target: CameraPose;
    if (view === 'craft' && craftPose) target = craftPose;
    else if (view === 'overview') target = overviewPose(voyagerFromSun, this.ovAz, this.ovEl, this.ovZoom);
    else target = { offset: [0, 0, 0], forward: [...this.dir], fov: voyagerFov };

    let pose = target;
    if (this.trans) {
      if (this.trans.startMs < 0) this.trans.startMs = nowMs;
      const u = (nowMs - this.trans.startMs) / (this.trans.seconds * 1000);
      if (u >= 1) this.trans = null;
      else if (this.trans.kind === 'approach') pose = approachPose(this.trans.from, target, u);
      else if (this.trans.kind === 'retreat') pose = approachPose(target, this.trans.from, 1 - u);
      else pose = blendPose(this.trans.from, target, easeInOut(u));
    }
    this.lastPose = pose;
    return pose;
  }

  private updateVoyager(nowMs: number, et: number, view: ViewId): void {
    const auto = autoLook(et);
    const entered = auto.scene !== null && auto.scene !== this.lastWindow;
    this.lastWindow = auto.scene;
    // 見回した後は、次に名場面の範囲へ入った時に自動へ戻す(見回した時にいた範囲の中では戻さない)
    if (this.mode === 'free' && entered) this.mode = 'auto';
    // 自動の間は、見どころが変わったらゆっくり向き直る。ボイジャー視点を見ていない間と、動きを減らす設定では、すぐ合わせる
    if (this.mode === 'auto' && this.follow !== auto.target) {
      this.aim(auto.target, et, nowMs, view === 'voyager' && !this.reducedMotion(), AUTO_LOOK_SECONDS);
    }
    if (!this.follow) return;
    // 追う相手の向きは毎回引き直す(再生中に相手が画面から逃げない)。向ける途中は始点と今の向きの間を進む
    const goal = lookDirection(this.follow, this.eph, et);
    if (this.lookAnim) {
      const u = (nowMs - this.lookAnim.startMs) / (this.lookAnim.seconds * 1000);
      if (u >= 1) {
        this.lookAnim = null;
        this.dir = goal;
      } else {
        slerp(this.lookAnim.startDir, goal, easeInOut(u), this.dir);
      }
    } else {
      this.dir = goal;
    }
  }
}
