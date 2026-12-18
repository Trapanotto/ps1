import { describe, expect, it } from 'vitest';
import { Pacer } from '../src/worker/pacer';

const FRAME_MS = 1000 / 59.29;

/** Runs the pacer on a virtual clock; every frame costs `cost` ms. Returns the emulated milliseconds. */
function simulate(ms: number, level: (emulated: number, now: number) => number | null, cost = 5): number {
  const pacer = new Pacer();
  let now = 1000;
  let emulated = 0;
  pacer.restart(now);
  while (now < 1000 + ms) {
    pacer.advance(now, level(emulated, now - 1000));
    if (pacer.delay === 0) {
      pacer.ran(FRAME_MS);
      emulated += FRAME_MS;
      now += cost;
    } else now += Math.ceil(pacer.delay); // timers fire late, never early
  }
  return emulated;
}

describe('Pacer', () => {
  it('runs in real time without sound', () => {
    expect(simulate(60_000, () => null) / 60_000).toBeCloseTo(1, 2);
  });

  it('corrects by at most 0.5 % for an empty or overfull audio queue', () => {
    expect(simulate(60_000, () => 0) / 60_000).toBeCloseTo(1.005, 3);
    expect(simulate(60_000, () => 8192) / 60_000).toBeCloseTo(0.995, 3);
  });

  it('settles near the target level although the sound card clock is 0.1 % fast', () => {
    const level = (emulated: number, t: number) => 2048 + emulated * 44.1 - t * 44.1 * 1.001;
    let last = 0;
    simulate(300_000, (e, t) => (last = level(e, t)));
    expect(last).toBeGreaterThan(1000);
    expect(last).toBeLessThan(4000);
  });

  it('drops time it cannot catch up instead of running fast afterwards', () => {
    const pacer = new Pacer();
    pacer.restart(0);
    pacer.advance(5000, null);
    let frames = 0;
    for (; pacer.delay === 0; frames++) pacer.ran(FRAME_MS);
    expect(frames).toBeLessThanOrEqual(6);
  });
});
