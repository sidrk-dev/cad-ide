import test from 'node:test';
import assert from 'node:assert/strict';

import {
  escapeHtml,
  formatNumber,
  renderFlatSvg,
  renderFlatView,
} from '../public/flat-view.js';

function channel(overrides = {}) {
  return {
    schema: 1,
    name: 'cable_tray',
    material: '5052-H32',
    thicknessMm: 2.286,
    bendRadiusMm: 0.8128,
    kFactor: 0.37,
    flat: {
      widthMm: 200,
      heightMm: 84,
      outline: [[0, 0], [200, 0], [200, 84], [0, 84]],
      cutouts: [[[80, 35], [120, 35], [120, 50], [80, 50]]],
      holes: [{ id: 'h1', x: 20, y: 24, diaMm: 4.2 }, { id: 'h2', x: 180, y: 40, diaMm: 4.2 }],
      bends: [
        { id: 'b1', line: [[0, 20], [200, 20]], angleDeg: 90, insideRadiusMm: 0.8128, up: true },
        { id: 'b2', line: [[0, 64], [200, 64]], angleDeg: 45, insideRadiusMm: 0.8128, up: false },
      ],
      flanges: [{ id: 'f1', lengthMm: 18, bendId: 'b1' }],
    },
    dxfFile: 'cable_tray.dxf',
    stepFile: 'cable_tray.step',
    source: 'cable_tray.py',
    ...overrides,
  };
}

const finding = (over = {}) => ({
  id: 'x1', severity: 'fail', rule: 'hole-near-bend', partIds: ['cable_tray'],
  message: 'Hole edge is too close to a bend', measured: 1.9, limit: 5.99, unit: 'mm', at: [20, 24], ...over,
});

const classTag = (html, cls) => html.match(new RegExp(`<[^>]*class="[^"]*\\b${cls}\\b[^"]*"[^>]*>`, 'g')) ?? [];

test('escapeHtml covers text and attribute contexts', () => {
  assert.equal(escapeHtml(`<b a="1" c='2'>&`), '&lt;b a=&quot;1&quot; c=&#39;2&#39;&gt;&amp;');
  assert.equal(escapeHtml(null), '');
});

test('formatNumber trims noise and never invents a value', () => {
  assert.equal(formatNumber(5.9900001), '5.99');
  assert.equal(formatNumber(0), '0');
  assert.equal(formatNumber(-0.0001, 3), '0');
  assert.equal(formatNumber(null), 'not given');
  assert.equal(formatNumber('12'), 'not given');
  assert.equal(formatNumber(Infinity), 'not given');
});

test('up and down bends are drawn differently without relying on colour', () => {
  const svg = renderFlatSvg(channel(), []);
  const [up] = classTag(svg, 'flat-bend-up');
  const [down] = classTag(svg, 'flat-bend-down');
  assert.ok(up && down);
  const dash = (tag) => tag.match(/stroke-dasharray="([^"]*)"/)?.[1];
  assert.ok(dash(up) && dash(down));
  assert.notEqual(dash(up), dash(down));
});

test('a bend with no direction is not drawn as up or down', () => {
  const sheet = channel();
  delete sheet.flat.bends[0].up;
  const html = renderFlatView({ sheet, findings: [], status: 'pass' });
  assert.equal(classTag(html, 'flat-bend-up').length, 0);
  assert.ok(classTag(html, 'flat-bend-unknown').length > 0);
  assert.match(html, /direction not given/);
});

test('a finding is marked at its own point, with y pointing up', () => {
  const svg = renderFlatSvg(channel(), [finding()]);
  const [marker] = classTag(svg, 'flat-marker');
  const [hole] = classTag(svg, 'flat-hole');
  const pos = marker.match(/transform="translate\(([-\d.]+) ([-\d.]+)\)"/);
  assert.ok(pos, marker);
  assert.equal(pos[1], hole.match(/cx="([-\d.]+)"/)[1]);
  assert.equal(pos[2], hole.match(/cy="([-\d.]+)"/)[1]);
  const low = Number(renderFlatSvg(channel(), [finding({ at: [20, 0] })]).match(/translate\([-\d.]+ ([-\d.]+)\)/)[1]);
  assert.ok(low > Number(pos[2]), 'smaller y sits lower on the screen');
});

test('a finding without a point is listed, not drawn at a made-up place', () => {
  const html = renderFlatView({ sheet: channel(), status: 'fail', findings: [finding({ at: null, message: 'Base is too narrow' })] });
  assert.equal(classTag(html, 'flat-marker').length, 0);
  assert.match(html, /Base is too narrow/);
  assert.match(html, /1\.9 mm/);
  assert.match(html, /5\.99 mm/);
});

test('project strings are escaped everywhere', () => {
  const evil = '"><img src=x onerror=alert(1)>';
  const sheet = channel({ name: evil, material: evil, source: evil });
  sheet.flat.bends[0].id = evil;
  sheet.flat.holes[0].id = evil;
  const html = renderFlatView({
    sheet, status: 'fail', reason: evil,
    findings: [finding({ message: evil, unit: evil, id: evil, rule: evil, severity: evil })],
    shop: { id: evil, source: evil, readOn: evil },
  }, { dxfHref: evil });
  assert.ok(!html.includes('<img'), 'no raw tag');
});

test('text in a numeric field cannot reach the drawing', () => {
  const evil = '1"/><script>alert(1)</script>';
  const sheet = channel();
  sheet.flat.holes[0].x = evil;
  sheet.flat.bends[0].line[0][0] = evil;
  const svg = renderFlatSvg(sheet, [finding({ at: [evil, 2] })]);
  assert.ok(!svg.includes('script'));
  assert.ok(!svg.includes('NaN'));
  assert.match(renderFlatView({ sheet, status: 'pass', findings: [] }), /1 hole and 1 bend could not be read and are not drawn/);
});

test('unfoldable false shows the reason and no drawing', () => {
  const html = renderFlatView({ sheet: { schema: 1, name: 'fused', unfoldable: false, reason: 'Sharp inside corner between two walls <3>' } });
  assert.match(html, /cannot be unfolded/i);
  assert.match(html, /Sharp inside corner between two walls &lt;3&gt;/);
  assert.ok(!html.includes('<svg'));
  assert.match(renderFlatSvg({ unfoldable: false }, []), /No reason was given/);
});

test('a flat plate shows no K-factor, because none was used', () => {
  const sheet = { name: 'plate', unfoldable: true, material: '5052-H32', thicknessMm: 2, kFactor: 0.4, flat: { widthMm: 30, heightMm: 20, outline: [[0, 0], [30, 0], [30, 20], [0, 20]], holes: [], bends: [] } };
  assert.doesNotMatch(renderFlatView({ status: 'pass', findings: [], sheet }), /K-factor/);
});

test('a part that can be unfolded has a button, and a file with several solids a choice', () => {
  const html = renderFlatView({ sheet: null, canUnfold: true, reason: 'Not unfolded yet' }, { canPost: true });
  assert.match(html, /data-flat="unfold"/);
  assert.doesNotMatch(renderFlatView({ sheet: null, canUnfold: false, reason: 'x' }, { canPost: true }), /data-flat/);
  const several = renderFlatView({ status: 'skipped', findings: [], sheet: { name: 'kit', unfoldable: false, reason: 'The file has 2 solids', solids: [{ index: 1, sizeMm: [10, 20, 2] }, { index: 2, sizeMm: [5, 5, 1] }] } }, { canPost: true });
  assert.match(several, /data-flat="solid" data-solid="2"/);
  assert.match(several, /10 × 20 × 2 mm/);
  assert.match(several, /Shop rules not checked/, 'not chosen is not failed');
});

test('an outline that cannot be read is reported, not drawn empty', () => {
  const sheet = channel();
  sheet.flat.outline = [[0, 0], ['a', 1]];
  assert.match(renderFlatSvg(sheet, []), /outline could not be read/i);
});

test('skipped or missing shop rules never look like a pass', () => {
  for (const payload of [
    { sheet: channel(), status: 'skipped', findings: [], reason: 'No row for this thickness' },
    { sheet: channel(), findings: [] },
    { sheet: channel(), status: 'PASS?', findings: [] },
  ]) {
    const html = renderFlatView(payload);
    assert.equal(classTag(html, 'is-pass').length, 0);
    assert.match(html, /not checked/i);
  }
  assert.match(renderFlatView({ sheet: channel(), status: 'skipped', reason: 'No row for this thickness' }), /No row for this thickness/);
});

test('a pass that carries a failing finding is shown as failing', () => {
  const html = renderFlatView({ sheet: channel(), status: 'pass', findings: [finding()] });
  assert.equal(classTag(html, 'is-pass').length, 0);
  assert.ok(classTag(html, 'is-fail').length > 0);
});

test('a flat plate has zero bends and is still drawn', () => {
  const sheet = channel();
  sheet.flat.bends = [];
  sheet.flat.flanges = [];
  const html = renderFlatView({ sheet, status: 'pass', findings: [] });
  assert.match(html, /<svg/);
  assert.match(html, /No bends/);
  assert.ok(classTag(html, 'is-pass').length > 0);
});
