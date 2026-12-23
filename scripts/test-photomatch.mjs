// Offline checks for finding the same photo at another size or shape (src/photomatch.ts).
//   node scripts/test-photomatch.mjs
import assert from 'node:assert/strict';
import { carryCrop, compare, pairUp } from '../src/photomatch.ts';

let passed = 0;
const check = (name, fn) => {
  fn();
  passed++;
  console.log(`ok  ${name}`);
};
/** A made-up scene: smooth blobs, seen through a window (x0..x1, y0..y1 of the scene, whose shape is 1.5). */
const scene = (seed) => {
  let s = seed;
  const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  const blobs = Array.from({ length: 9 }, () => [rnd() * 1.5, rnd(), 0.05 + rnd() * 0.25, rnd() * 2 - 1]);
  return (x, y) => 0.5 + 0.25 * blobs.reduce((v, [bx, by, r, a]) => v + a * Math.exp(-((x - bx) ** 2 + (y - by) ** 2) / (2 * r * r)), 0);
};
const shot = (f, w, { x0 = 0, x1 = 1, y0 = 0, y1 = 1, gain = 1 } = {}) => {
  const ratio = (1.5 * (x1 - x0)) / (y1 - y0);
  const h = Math.round(w / ratio);
  const px = new Float32Array(w * h);
  for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) px[j * w + i] = f(1.5 * (x0 + ((i + 0.5) / w) * (x1 - x0)), y0 + ((j + 0.5) / h) * (y1 - y0)) * gain;
  return { w, h, px, ratio };
};
const near = (a, b, t = 0.002) => assert.ok(Math.abs(a - b) < t, `${a} vs ${b}`);

check('the same photo at another size and brightness', () => {
  const m = compare(shot(scene(5), 60), shot(scene(5), 150, { gain: 0.8 }));
  assert.ok(m.score > 0.99, String(m.score));
});
check('the 3:2 original of a 16:9 crop', () => {
  const y = (1 - 1.5 / (16 / 9)) / 2;
  const m = compare(shot(scene(5), 60, { y0: y, y1: 1 - y }), shot(scene(5), 150));
  assert.ok(m.score > 0.985, String(m.score));
  near(m.shared, 16 / 9, 0.01);
});
check('different photos', () => assert.ok(compare(shot(scene(5), 60), shot(scene(99), 60)).score < 0.8));
check('a blank picture matches nothing', () => assert.ok(compare(shot(() => 0.9, 40), shot(() => 0.9, 40)).score < 0));
check('each new photo is used once', () => {
  const from = [1, 2, 3].map((n) => ({ id: `a${n}`, tiny: shot(scene(n * 7), 60) }));
  const to = [3, 1, 2, 9].map((n) => ({ id: `b${n}`, tiny: shot(scene(n * 7), 90) }));
  const pairs = pairUp(from, to);
  assert.deepEqual(pairs.map((p) => `${p.from}>${p.to}`).sort(), ['a1>b1', 'a2>b2', 'a3>b3']);
  assert.ok(pairs.every((p) => p.sure));
});

const window_ = (crop, slot, ratio) => {
  const p = ratio > slot ? { w: slot / ratio, h: 1 } : { w: 1, h: ratio / slot };
  return { w: p.w / crop.zoom, h: p.h / crop.zoom, cx: crop.cx, cy: crop.cy };
};
check('the same shape keeps its crop', () => {
  const c = carryCrop({ zoom: 1.4, cx: 0.4, cy: 0.55 }, 0.8, 1.5, 1.5, 1.5).crop;
  near(c.zoom, 1.4), near(c.cx, 0.4), near(c.cy, 0.55);
});
check('a taller original shows the same part', () => {
  const old = { zoom: 1, cx: 0.3, cy: 0.5 };
  const c = carryCrop(old, 0.8, 16 / 9, 1.5, 16 / 9).crop;
  const a = window_(old, 0.8, 16 / 9);
  const b = window_(c, 0.8, 1.5);
  near(b.w, a.w), near(b.cx, 0.3), near(b.cy, 0.5);
  near(c.zoom, 16 / 9 / 1.5);
});
check('a crop past the edge is kept inside', () => near(carryCrop({ zoom: 1, cx: 0, cy: 0.5 }, 0.8, 1.5, 1.5, 1.5).crop.cx, 0.8 / 1.5 / 2));

check('a new photo that stops short says so', () => {
  assert.equal(carryCrop({ zoom: 1.35, cx: 0.9, cy: 0.5 }, 0.8, 16 / 9, 4 / 3, 4 / 3).moved, true);
  assert.equal(carryCrop({ zoom: 1, cx: 0.5, cy: 0.5 }, 0.8, 16 / 9, 4 / 3, 4 / 3).moved, false);
});

console.log(`\n${passed} checks passed`);
