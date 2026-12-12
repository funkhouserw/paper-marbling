// Ox gall: per-drop strength, the opening rule, and the bath-wide level that rises with each colour.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Marble } from './engine.js';
import { Film } from './film.js';
import { Wake } from './wake.js';
import { Resvg } from '@resvg/resvg-js';
import { renderPrint } from './print.js';

const area = ({ xy, n }) => {
  let s = 0;
  for (let i = 0, k = n - 1; i < n; k = i++) s += xy[k * 2] * xy[i * 2 + 1] - xy[i * 2] * xy[k * 2 + 1];
  return Math.abs(s) / 2;
};
const tank = (Engine = Marble, spreading = false) => {
  const m = new Engine({ width: 1000, height: 700, seed: 1, viscosity: 1000 });
  if (spreading) m.openWater();
  return m;
};
const lone = (o, Engine) => {
  const m = tank(Engine);
  m.drop({ quantity: 0.5, ...o });
  m.runUntilIdle();
  return area(m.polys[0]);
};

for (const [name, Engine] of [['Classic', Marble], ['Film', Film]]) {
  test(`${name}: gall 1 spreads as drops always have, and more gall spreads further`, () => {
    const plain = lone({}, Engine);
    assert.ok(Math.abs(lone({ gall: 1 }, Engine) - plain) < 0.01 * plain);
    assert.ok(lone({ gall: 3 }, Engine) > plain * 1.3);
    assert.ok(lone({ gall: 0.3 }, Engine) < plain * 0.8);
  });

  test(`${name}: a drop no stronger than the ink it lands on stays a dot; a stronger one opens`, () => {
    const second = (gall) => {
      const m = tank(Engine);
      m.drop({ quantity: 1.5, gall: 1, color: '#111111' });
      m.settle();
      const d = m.drop({ quantity: 0.2, gall, color: '#999999' });
      m.runUntilIdle();
      return area(m.polys.find((p) => p.color === '#999999')) / (Math.PI * d.maxArea);
    };
    assert.ok(second(1) < 1.1, `equal gall stays at its plain size: ${second(1)}`);
    assert.ok(second(4) > 1.3, `more gall opens over the ink: ${second(4)}`);
  });
}

test('Spreading: against ink a drop gets its gall margin of its spread', () => {
  const second = (gall) => {
    const m = tank(Marble, true);
    m.drop({ quantity: 1.5, gall: 1, color: '#111111' });
    m.settle();
    const d = m.drop({ quantity: 0.2, gall, color: '#999999' });
    m.runUntilIdle();
    return area(m.polys.find((p) => p.color === '#999999')) / (Math.PI * d.maxArea);
  };
  assert.ok(second(1) < 1.1);
  assert.ok(second(6) > second(2) && second(2) > 1.05, `${second(2)} then ${second(6)}`);
});

test('the bath gives each new colour more gall, starts again on a new tank, and replays', () => {
  const m = tank();
  m.setGall({ start: 1, step: 0.5 });
  const a = m.drop({ color: '#111111' });
  const b = m.drop({ color: '#222222' });
  const c = m.drop({ color: '#111111' });
  const own = m.drop({ color: '#333333', gall: 0.2 });
  assert.deepEqual([a.gall, b.gall, c.gall, own.gall], [1, 1.5, 1, 0.2]);
  m.runUntilIdle();
  const again = tank().replay(m.log);
  again.runUntilIdle();
  assert.deepEqual(again.polys.map((p) => Math.round(area(p))), m.polys.map((p) => Math.round(area(p))));
  assert.equal(tank().drop({ color: '#222222' }).gall, undefined, 'a new tank has no gall until it is set');
  m.setGall({ on: false });
  assert.equal(m.drop({ color: '#444444' }).gall, undefined);
});

test('Classic: a second gall drop opens over a colour an earlier gall drop already cut', () => {
  const m = tank(Marble);
  m.broom({ n: 40, size: 0.15, color: '#1f4e79' });
  m.settle();
  m.runUntilIdle();
  for (const x of [-180, -60, 60]) {
    m.drop({ x, y: 0, quantity: 0.5, color: 'clear', gall: 3 });
    m.settle();
    m.runUntilIdle();
    assert.equal(m.shapesAt(x, 0, { one: true }).length, 0, `bare bath at x=${x}`);
  }
});

for (const [name, Engine, extra] of [['Film', Film, {}], ['Wake', Wake, { viscosity: 227 }]]) {
  test(`${name}: clear drops & broom over Stripes (with Keep cells separate ON) cut real bare-bath holes across stripe boundaries and cracks without colour bulges (Bug 1)`, async () => {
    const m = new Engine({ width: 400, height: 300, seed: 5, ...extra });
    assert.equal(m.separateOn, true);
    // Two adjacent stripe bands separated by a 2 mm bare crack along y = 0, plus full stripes.
    m.paint({ path: [[-180, -35], [180, -35]], width: 68, color: '#224466' });
    m.paint({ path: [[-180, 35], [180, 35]], width: 68, color: '#b5793f' });
    m.settle();
    // Clear drop landing directly in the 2 mm crack between stripes must still open a real hole spanning both stripes.
    m.drop({ x: -70, y: 0, quantity: 0.2, spreading: 4, color: 'clear' });
    // Clear broom across the two stripes (some on stripes, some across boundary).
    m.broom({ n: 10, x: 70, y: 0, w: 120, h: 110, size: 0.04, spreading: 5, color: 'clear' });
    m.settle();
    // Later ink dropped inside the crack hole sits on top and stays coloured.
    m.drop({ x: -70, y: 0, quantity: 0.01, color: '#dd3322' });
    m.runUntilIdle();

    const clearHoles = m.polys.filter((p) => p.clear && p.hole);
    assert.ok(clearHoles.length >= 2, `${name}: created standalone clear holes (${clearHoles.length})`);
    assert.ok(clearHoles.every((p) => !p.group && !p.gall), `${name}: clear cutouts stay standalone without evenodd cloning`);

    // Crack hole at (-70, 0) expanded past the 2 mm gap into both stripes; the later 0.01 mL
    // red drop at (-70, 0) has exact radius sqrt(400/pi) = 11.3 mm, so (-70, +/-15) lies in bare bath.
    for (const [sx, sy] of [[-70, -15], [-70, 15]]) {
      assert.equal(m.shapeAt(sx, sy), null, `${name}: bare bath across stripe seam at (${sx}, ${sy})`);
    }
    assert.equal(m.shapeAt(-70, 0)?.[0]?.color, '#dd3322', `${name}: later ink inside hole sits on top`);

    // Check rendered SVG pixels (opaque bath #f4efe2 AND transparent bath) + printed output have zero solid colour bumps across stripe boundaries.
    const samplePx = (png, x, y) => {
      const px = Math.round(((x + m.width / 2) / m.width) * png.width);
      const py = Math.round(((m.height / 2 - y) / m.height) * png.height);
      const k = (py * png.width + px) * 4;
      return [png.pixels[k], png.pixels[k + 1], png.pixels[k + 2], png.pixels[k + 3]];
    };
    const opaquePng = new Resvg(m.toSVG()).render();
    for (const [sx, sy] of [[-70, -15], [-70, 15]]) {
      const [r, g, b] = samplePx(opaquePng, sx, sy);
      assert.ok(r > 235 && g > 230 && b > 215, `${name} opaque SVG shows bath at (${sx},${sy}), got rgb(${r},${g},${b})`);
    }
    const [ir, ig, ib] = samplePx(opaquePng, -70, 0);
    assert.ok(ir > 190 && ig < 80 && ib < 60, `${name} opaque SVG shows later red ink in hole (${ir},${ig},${ib})`);

    const savedBath = m.bath;
    m.setBath({ color: null });
    const clearPng = new Resvg(m.toSVG()).render();
    for (const [sx, sy] of [[-70, -15], [-70, 15]]) {
      assert.equal(samplePx(clearPng, sx, sy)[3], 0, `${name} transparent bath punches real alpha=0 hole at (${sx},${sy})`);
    }
    assert.ok(samplePx(clearPng, -70, 0)[3] > 240, `${name} transparent bath keeps later ink opaque`);
    m.setBath({ color: savedBath });

    const printed = await renderPrint(m, { width: 400, smooth: 2, grain: 0, mottle: 0 });
    for (const [sx, sy] of [[-70, -15], [-70, 15]]) {
      const px = Math.round(((sx + m.width / 2) / m.width) * printed.width);
      const py = Math.round(((m.height / 2 - sy) / m.height) * printed.height);
      const k = (py * printed.width + px) * 4;
      assert.ok(printed.data[k] > 235 && printed.data[k + 1] > 230 && printed.data[k + 2] > 215, `${name} renderPrint shows bare paper inside clear hole at (${sx},${sy})`);
    }
  });
}

test('freezing a colour carries overlapping clear gall cutouts above it so holes stay open (A-1)', () => {
  for (const Engine of [Marble, Film, Wake]) {
    const m = new Engine({ width: 600, height: 420, seed: 1 });
    m.drop({ x: 0, y: 0, quantity: 2, color: '#1f3a5f' });
    m.runUntilIdle();
    m.drop({ x: 0, y: 0, quantity: 0.3, color: 'clear', gall: 4 });
    m.runUntilIdle();
    assert.equal(m.shapesAt(0, 0).length, 0, `${Engine.name}: hole is bare bath before freeze`);
    m.freeze({ x: 60, y: 0, at: m.time });
    m.runUntilIdle();
    assert.equal(m.shapesAt(0, 0).length, 0, `${Engine.name}: hole stays bare bath after freezing host`);
  }
});
