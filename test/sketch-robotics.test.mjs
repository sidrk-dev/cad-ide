import test from 'node:test';
import assert from 'node:assert/strict';
import {
  addEntity,
  addPoint,
  chamferCorner,
  circularPattern,
  cornerLines,
  createSketch,
  exportSketch,
  exportSketchDxf,
  exportSketchForAgent,
  fillet,
  getPoint,
  linearPattern,
  planeFrame,
  setEntityTag,
  solve,
  summarizeSketch,
} from '../public/sketch-core.js';

const approx = (a, b, tol = 1e-6) => Math.abs(a - b) <= tol;

test('circularPattern creates 6-hole Ø60 mm bolt circle with exact positions', () => {
  const sk = createSketch({ name: 'Flange' });
  const seed = addEntity(sk, { type: 'circle', c: addPoint(sk, 30, 0).id, r: 1.7 });
  setEntityTag(sk, seed.id, 'M3 clearance');

  const created = circularPattern(sk, [seed.id], {
    centerX: 0,
    centerY: 0,
    count: 6,
    totalAngleDeg: 360,
    includeOriginals: false,
    addConstructionCircle: true,
  });

  // 5 new hole copies (plus 1 original = 6 holes total)
  assert.equal(created.length, 5);
  assert.ok(created.boltCircle && created.boltCircle.construction);
  assert.ok(approx(created.boltCircle.r, 30));

  const holes = sk.entities.filter(e => e.type === 'circle' && !e.construction);
  assert.equal(holes.length, 6);
  assert.ok(holes.every(h => h.tag === 'M3 clearance'));
  assert.ok(holes.every(h => approx(h.r, 1.7)));

  for (let i = 0; i < 6; i++) {
    const expectedAngle = (i * 2 * Math.PI) / 6;
    const ex = 30 * Math.cos(expectedAngle);
    const ey = 30 * Math.sin(expectedAngle);
    const match = holes.find(h => {
      const c = getPoint(sk, h.c);
      return approx(c.x, ex, 1e-5) && approx(c.y, ey, 1e-5);
    });
    assert.ok(match, `missing bolt hole at angle ${(expectedAngle * 180) / Math.PI}° (${ex.toFixed(3)}, ${ey.toFixed(3)})`);
  }
});

test('circularPattern supports partial arc and includeOriginals', () => {
  const sk = createSketch();
  const pt = addEntity(sk, { type: 'point', p: addPoint(sk, 10, 0).id });
  const created = circularPattern(sk, [pt.id], {
    centerX: 0,
    centerY: 0,
    count: 3,
    totalAngleDeg: 90,
    includeOriginals: true,
  });
  assert.equal(created.length, 3);
  const pts = created.map(e => getPoint(sk, e.p));
  assert.ok(approx(pts[0].x, 10) && approx(pts[0].y, 0));
  assert.ok(approx(pts[1].x, 10 * Math.SQRT1_2, 1e-5) && approx(pts[1].y, 10 * Math.SQRT1_2, 1e-5));
  assert.ok(approx(pts[2].x, 0) && approx(pts[2].y, 10));
});

test('linearPattern creates a 2x3 mounting hole grid', () => {
  const sk = createSketch({ name: 'Mounting Plate' });
  const seed = addEntity(sk, { type: 'circle', c: addPoint(sk, 5, 10).id, r: 2.2 });
  setEntityTag(sk, seed.id, 'M4 clearance');

  const created = linearPattern(sk, [seed.id], {
    countX: 2,
    countY: 3,
    spacingX: 25,
    spacingY: 15,
    angleDeg: 0,
  });

  assert.equal(created.length, 5);
  const holes = sk.entities.filter(e => e.type === 'circle');
  assert.equal(holes.length, 6);
  assert.ok(holes.every(h => h.tag === 'M4 clearance'));

  for (let iy = 0; iy < 3; iy++) {
    for (let ix = 0; ix < 2; ix++) {
      const ex = 5 + ix * 25;
      const ey = 10 + iy * 15;
      const match = holes.find(h => {
        const c = getPoint(sk, h.c);
        return approx(c.x, ex) && approx(c.y, ey);
      });
      assert.ok(match, `missing grid hole at (${ex}, ${ey})`);
    }
  }
});

test('chamferCorner trims two meeting lines by 2 mm and inserts a 45° chamfer segment', () => {
  const sk = createSketch({ name: 'Bracket' });
  const p0 = addPoint(sk, 0, 0).id;
  const p1 = addPoint(sk, 20, 0).id;
  const p2 = addPoint(sk, 20, 15).id;
  const l1 = addEntity(sk, { type: 'line', p1: p0, p2: p1 });
  const l2 = addEntity(sk, { type: 'line', p1: p1, p2: p2 });

  const ch = chamferCorner(sk, l1.id, l2.id, 2);
  assert.ok(ch);
  assert.equal(ch.type, 'line');

  const a = getPoint(sk, ch.p1);
  const b = getPoint(sk, ch.p2);
  assert.ok(approx(a.x, 18) && approx(a.y, 0));
  assert.ok(approx(b.x, 20) && approx(b.y, 2));

  // Verify chamfer length = sqrt(2^2 + 2^2) = 2*sqrt(2)
  assert.ok(approx(Math.hypot(b.x - a.x, b.y - a.y), Math.SQRT2 * 2));
  assert.ok(solve(sk).ok);

  // Asymmetric chamfer test (distanceA = 3, distanceB = 5)
  const q0 = addPoint(sk, 50, 0).id;
  const q1 = addPoint(sk, 70, 0).id;
  const q2 = addPoint(sk, 70, 20).id;
  const m1 = addEntity(sk, { type: 'line', p1: q0, p2: q1 });
  const m2 = addEntity(sk, { type: 'line', p1: q1, p2: q2 });
  const ch2 = chamferCorner(sk, m1.id, m2.id, 3, 5);
  assert.ok(ch2);
  assert.ok(approx(getPoint(sk, ch2.p1).x, 67) && approx(getPoint(sk, ch2.p1).y, 0));
  assert.ok(approx(getPoint(sk, ch2.p2).x, 70) && approx(getPoint(sk, ch2.p2).y, 5));
});

test('fillet and chamfer work on a corner that a construction diagonal also meets', () => {
  const corner = () => {
    const sk = createSketch({ name: 'Center rectangle' });
    const [a, b, c] = [[0, 0], [20, 0], [20, 15]].map(([x, y]) => addPoint(sk, x, y).id);
    const real = [addEntity(sk, { type: 'line', p1: a, p2: b }), addEntity(sk, { type: 'line', p1: b, p2: c })];
    addEntity(sk, { type: 'line', p1: b, p2: addPoint(sk, 0, 15).id, construction: true });
    return { sk, b, real };
  };
  const one = corner();
  assert.deepEqual(cornerLines(one.sk, one.b).map((l) => l.id), one.real.map((l) => l.id));
  const arc = fillet(one.sk, one.b, 3);
  assert.ok(arc && solve(one.sk).ok);
  const two = corner();
  const cut = chamferCorner(two.sk, ...cornerLines(two.sk, two.b).map((l) => l.id), 2);
  assert.ok(approx(getPoint(two.sk, cut.p1).x, 18) && approx(getPoint(two.sk, cut.p2).y, 2) && solve(two.sk).ok);
});

test('setEntityTag persists in exportSketchForAgent v2 JSON and clears cleanly', () => {
  const frame = planeFrame([0, 0, 1], [0, 0, 5]);
  const sk = createSketch({ name: 'Bearing Housing', frame });
  const c1 = addEntity(sk, { type: 'circle', c: addPoint(sk, 0, 0).id, r: 14 });
  const c2 = addEntity(sk, { type: 'circle', c: addPoint(sk, 25, 0).id, r: 1.6 });
  const c3 = addEntity(sk, { type: 'circle', c: addPoint(sk, -25, 0).id, r: 4 });

  setEntityTag(sk, c1.id, '6001 press fit');
  setEntityTag(sk, c2.id, 'M3 heat-set');
  setEntityTag(sk, c3.id, 'Ø8 H7 dowel');
  // Clearing a tag removes the property
  setEntityTag(sk, c3.id, '   ');

  const json = exportSketchForAgent(sk, { part: 'Housing' });
  assert.equal(json.version, 2);
  assert.deepEqual(json, exportSketch(sk, { part: 'Housing' }));

  const ec1 = json.entities.find(e => e.id === c1.id);
  const ec2 = json.entities.find(e => e.id === c2.id);
  const ec3 = json.entities.find(e => e.id === c3.id);
  assert.equal(ec1.tag, '6001 press fit');
  assert.equal(ec2.tag, 'M3 heat-set');
  assert.equal('tag' in ec3, false);

  const sum = summarizeSketch(sk);
  assert.ok(sum.some(s => s.includes('[6001 press fit]')));
  assert.ok(sum.some(s => s.includes('[M3 heat-set]')));
});

test('exportSketchDxf emits valid DXF R12 ASCII with LINE, CIRCLE, ARC and tessellated SPLINE', () => {
  const sk = createSketch({ name: 'Laser Plate' });
  const a = addPoint(sk, 0, 0).id;
  const b = addPoint(sk, 40, 0).id;
  addEntity(sk, { type: 'line', p1: a, p2: b });
  // Construction line must be skipped
  addEntity(sk, { type: 'line', p1: addPoint(sk, 0, 10).id, p2: addPoint(sk, 40, 10).id, construction: true });
  // Non-construction circle
  addEntity(sk, { type: 'circle', c: addPoint(sk, 20, 20).id, r: 5 });
  // Non-construction arc
  addEntity(sk, { type: 'arc', c: addPoint(sk, 10, 10).id, p1: addPoint(sk, 15, 10).id, p2: addPoint(sk, 10, 15).id });
  // Spline tessellated into LINE segments
  addEntity(sk, {
    type: 'spline',
    pts: [addPoint(sk, 0, 20).id, addPoint(sk, 10, 25).id, addPoint(sk, 20, 20).id],
  });

  const dxf = exportSketchDxf(sk);
  const tokens = dxf.trim().split('\n');

  assert.equal(tokens[0], '0');
  assert.equal(tokens[1], 'SECTION');
  assert.ok(dxf.includes('\nAC1009\n'));
  assert.ok(dxf.includes('SECTION\n2\nENTITIES\n'));
  assert.ok(dxf.includes('0\nLINE\n'));
  assert.ok(dxf.includes('0\nCIRCLE\n'));
  assert.ok(dxf.includes('0\nARC\n'));
  assert.ok(dxf.trimEnd().endsWith('0\nEOF'));

  // Count entities: 1 line + 1 circle + 1 arc + tessellated spline lines (2*8 or 2*24)
  const circleCount = tokens.filter(t => t === 'CIRCLE').length;
  const arcCount = tokens.filter(t => t === 'ARC').length;
  const lineCount = tokens.filter(t => t === 'LINE').length;
  assert.equal(circleCount, 1);
  assert.equal(arcCount, 1);
  assert.ok(lineCount > 10, `expected tessellated spline lines, got ${lineCount}`);

  // Construction line at y=10 -> y=10 should not appear as a LINE from (0,10) to (40,10)
  assert.ok(!dxf.includes('10\n0\n20\n10\n30\n0\n11\n40\n21\n10\n31\n0'));
});
