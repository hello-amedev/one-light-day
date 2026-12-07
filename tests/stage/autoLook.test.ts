// 再生中の視点の向き(SPEC.md「再生中の視点の向き」)の検査。
// 利用者が向きを決めていない間は、名場面の範囲ごとにその相手を向き、範囲の外は太陽を向く。見回した後は次の範囲で自動に戻る。
import { describe, expect, it } from 'vitest';
import { etFromIso } from '../../src/lib/ephemeris/time';
import { autoLook, SCENES, type LookTarget } from '../../src/lib/scenes';
import { AUTO_LOOK_SECONDS, CameraRig } from '../../src/stage/camera';
import { lookDirection } from '../../src/stage/look';
import { angleBetween, DEG } from '../../src/stage/math';
import type { ViewId } from '../../src/lib/store';
import { loadFromDisk } from '../ephemeris/helpers';

const { eph } = loadFromDisk();
const DAY = 86400;
const sceneEt = (id: string): number => SCENES.find((s) => s.id === id)!.et;

/** 1 コマ描いた時のボイジャー視点の向き */
function forwardAt(rig: CameraRig, nowMs: number, et: number, view: ViewId = 'voyager') {
  return rig.update(nowMs, view, et, eph.position('voyager1', 'sun', et)).forward;
}

/** いまの向きが、相手の方向と 0.01 度以内か */
function facing(forward: [number, number, number], target: LookTarget, et: number): boolean {
  return angleBetween(forward, lookDirection(target, eph, et)) < 0.01 * DEG;
}

describe('自動で向く相手', () => {
  it('名場面の範囲の中はその相手、外は太陽', () => {
    expect(autoLook(sceneEt('jupiter') - 9 * DAY)).toEqual({ scene: 'jupiter', target: 'jupiter' });
    expect(autoLook(sceneEt('saturn') + 9 * DAY)).toEqual({ scene: 'saturn', target: 'saturn' });
    expect(autoLook(sceneEt('jupiter') - 11 * DAY)).toEqual({ scene: null, target: 'sun' });
    expect(autoLook(sceneEt('heliopause'))).toEqual({ scene: 'heliopause', target: 'ahead' });
    expect(autoLook(etFromIso('2000-01-01T00:00:00Z'))).toEqual({ scene: null, target: 'sun' });
  });

  // 太陽に固定すると、近づく木星・土星が画面に入らない理由(昼の側から近づくので、太陽のほぼ反対側にある)
  for (const planet of ['jupiter', 'saturn'] as const) {
    it(`${planet} へ近づく間(最接近の 5 日前)は、太陽と惑星がボイジャーから見て 120 度以上離れている`, () => {
      const et = sceneEt(planet) - 5 * DAY;
      const sep = angleBetween(eph.position('sun', 'voyager1', et), eph.position(planet, 'voyager1', et));
      expect(sep).toBeGreaterThan(120 * DEG);
    });
  }
});

describe('ボイジャー視点の向き(カメラ)', () => {
  it('再生で木星の範囲へ入ると、約 1.5 秒かけて木星へ向き直り、範囲を出ると太陽へ戻る', () => {
    const rig = new CameraRig(eph);
    const before = sceneEt('jupiter') - 11 * DAY;
    rig.initLook(null, before);
    expect(facing(forwardAt(rig, 0, before), 'sun', before)).toBe(true);

    const inside = sceneEt('jupiter') - 9 * DAY;
    const mid = forwardAt(rig, 1000, inside);
    // 向き直りの途中(始まったコマはまだ太陽の向き)
    expect(facing(mid, 'jupiter', inside)).toBe(false);
    expect(rig.animating).toBe(true);
    expect(facing(forwardAt(rig, 1000 + AUTO_LOOK_SECONDS * 1000, inside), 'jupiter', inside)).toBe(true);

    const after = sceneEt('jupiter') + 11 * DAY;
    forwardAt(rig, 5000, after);
    expect(facing(forwardAt(rig, 5000 + AUTO_LOOK_SECONDS * 1000, after), 'sun', after)).toBe(true);
  });

  it('全体を俯瞰を見ている間は、向きを裏ですぐ合わせる', () => {
    const rig = new CameraRig(eph);
    rig.initLook(null, sceneEt('saturn') - 20 * DAY);
    const et = sceneEt('saturn') - 5 * DAY;
    rig.update(0, 'overview', et, eph.position('voyager1', 'sun', et));
    expect(rig.animating).toBe(false);
    expect(facing(forwardAt(rig, 16, et), 'saturn', et)).toBe(true);
  });

  it('動きを減らす設定では、すぐ切り替える', () => {
    const rig = new CameraRig(eph, { reducedMotion: () => true });
    rig.initLook(null, sceneEt('saturn') - 20 * DAY);
    const et = sceneEt('saturn') - 5 * DAY;
    expect(facing(forwardAt(rig, 0, et), 'saturn', et)).toBe(true);
  });

  it('見回した後は、同じ範囲の中では戻さず、次の名場面の範囲へ入った時に自動へ戻る', () => {
    const rig = new CameraRig(eph, { reducedMotion: () => true });
    const inJupiter = sceneEt('jupiter') - 2 * DAY;
    rig.initLook(null, inJupiter);
    forwardAt(rig, 0, inJupiter);
    rig.dragVoyager(400, 0, 800, 60);
    const looked = forwardAt(rig, 16, inJupiter);
    expect(facing(looked, 'jupiter', inJupiter)).toBe(false);

    // 同じ範囲の中と、範囲の外(土星までの間)では、見回した向きのまま
    const laterInJupiter = sceneEt('jupiter') + 2 * DAY;
    expect(angleBetween(forwardAt(rig, 32, laterInJupiter), looked)).toBeLessThan(1e-9);
    const cruise = sceneEt('jupiter') + 100 * DAY;
    expect(angleBetween(forwardAt(rig, 48, cruise), looked)).toBeLessThan(1e-9);

    // 土星の範囲へ入ると、自動に戻って土星を向く
    const inSaturn = sceneEt('saturn') - 9 * DAY;
    expect(facing(forwardAt(rig, 64, inSaturn), 'saturn', inSaturn)).toBe(true);
  });

  it('「視点の向き」で選んだ相手は、名場面の範囲へ入っても追い続ける', () => {
    const rig = new CameraRig(eph, { reducedMotion: () => true });
    const cruise = sceneEt('jupiter') - 30 * DAY;
    rig.initLook(null, cruise);
    rig.look('earth', cruise, 0, false);
    const inJupiter = sceneEt('jupiter') - 5 * DAY;
    expect(facing(forwardAt(rig, 16, inJupiter), 'earth', inJupiter)).toBe(true);
  });

  it('名場面から移って追っていた相手を手放すと、自動(範囲の外なら太陽)へ戻る', () => {
    const rig = new CameraRig(eph, { reducedMotion: () => true });
    const et = sceneEt('jupiter');
    rig.initLook('io', et);
    expect(facing(forwardAt(rig, 0, et), 'io', et)).toBe(true);
    rig.resumeAuto();
    expect(facing(forwardAt(rig, 16, et), 'jupiter', et)).toBe(true);
    const after = et + 11 * DAY;
    expect(facing(forwardAt(rig, 32, after), 'sun', after)).toBe(true);
  });
});
