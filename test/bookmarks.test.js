import test from 'node:test';
import assert from 'node:assert/strict';
import {
  decodeViewHash,
  decodeViewState,
  encodeViewHash,
  encodeViewState,
  normalizeViewState,
} from '../public/bookmarks.js';

test('encodeViewState and decodeViewState round-trip perspective view with hidden parts', () => {
  const input = {
    camera: {
      position: [125.4321, -240.5, 180.125],
      target: [10.25, 0, 45.75],
      projection: 'persp',
      orthoZoom: 1,
      orthoHalfH: null,
    },
    section: {
      x: { enabled: false, value: 0, flip: false },
      y: { enabled: false, value: 0, flip: false },
      z: { enabled: false, value: 0, flip: false },
      showHelpers: true,
      tintInterior: true,
    },
    hidden: ['CoverTop', 'Screw_M3_01', 'CoverTop'], // duplicate deduped
    isolated: [],
    showFasteners: false,
  };

  const encoded = encodeViewState(input);
  assert.match(encoded, /^[A-Za-z0-9_-]+$/);

  const decoded = decodeViewState(encoded);
  assert.deepEqual(decoded.camera.position, [125.432, -240.5, 180.125]);
  assert.deepEqual(decoded.camera.target, [10.25, 0, 45.75]);
  assert.equal(decoded.camera.projection, 'persp');
  assert.deepEqual(decoded.hidden, ['CoverTop', 'Screw_M3_01']);
  assert.deepEqual(decoded.isolated, []);
  assert.equal(decoded.showFasteners, false);
  assert.equal(decoded.section.x.enabled, false);
});

test('encodeViewHash and decodeViewHash round-trip orthographic view, sections, and isolated UTF-8 parts', () => {
  const input = {
    camera: {
      position: [0, -320, 90],
      target: [0, 0, 90],
      projection: 'ortho',
      orthoZoom: 2.35,
      orthoHalfH: 85.125,
    },
    section: {
      x: { enabled: true, value: 12.5, flip: true },
      y: { enabled: false, value: 99, flip: false },
      z: { enabled: true, value: -4.25, flip: false },
      showHelpers: false,
      tintInterior: false,
    },
    hidden: [],
    isolated: ['Wrist_Hub', 'Bearing_6806', 'Pièce_Δ'],
    showFasteners: true,
  };

  const hash = encodeViewHash(input);
  assert.ok(hash.startsWith('#view='));

  const decoded = decodeViewHash(hash);
  assert.equal(decoded.camera.projection, 'ortho');
  assert.equal(decoded.camera.orthoZoom, 2.35);
  assert.equal(decoded.camera.orthoHalfH, 85.125);
  assert.deepEqual(decoded.section.x, { enabled: true, value: 12.5, flip: true });
  assert.equal(decoded.section.y.enabled, false);
  assert.deepEqual(decoded.section.z, { enabled: true, value: -4.25, flip: false });
  assert.equal(decoded.section.showHelpers, false);
  assert.equal(decoded.section.tintInterior, false);
  assert.deepEqual(decoded.isolated, ['Wrist_Hub', 'Bearing_6806', 'Pièce_Δ']);
  assert.equal(decoded.showFasteners, true);

  // Also works when combined with other hash parameters
  const combined = `#foo=bar&${hash.slice(1)}&baz=1`;
  assert.deepEqual(decodeViewHash(combined), decoded);
});

test('decodeViewState and decodeViewHash reject malformed inputs gracefully', () => {
  assert.equal(decodeViewState(''), null);
  assert.equal(decodeViewState('not!valid!base64'), null);
  assert.equal(decodeViewState('e30'), null); // "{}" missing v/p/t
  assert.equal(decodeViewHash(''), null);
  assert.equal(decodeViewHash('#other=123'), null);
  assert.equal(decodeViewHash('#view=%%%'), null);
  assert.equal(normalizeViewState(null), null);
  assert.equal(normalizeViewState({ camera: { position: [1, NaN, 3], target: [0, 0, 0] } }), null);
});

test('bookmarks round-trip optional kinematic pose while remaining backward-compatible with pose-less views', () => {
  const withPose = {
    camera: {
      position: [200, -300, 500],
      target: [0, 0, 425],
      projection: 'persp',
      orthoZoom: 1,
      orthoHalfH: null,
    },
    section: {
      x: { enabled: false, value: 0, flip: false },
      y: { enabled: false, value: 0, flip: false },
      z: { enabled: false, value: 0, flip: false },
      showHelpers: true,
      tintInterior: true,
    },
    hidden: [],
    isolated: [],
    showFasteners: true,
    pose: { q: -15.5, f: 110, w: 80.25, side: 22.5 },
  };

  const hash = encodeViewHash(withPose);
  const decoded = decodeViewHash(hash);
  assert.deepEqual(decoded.pose, { q: -15.5, f: 110, w: 80.25, side: 22.5 });

  // Legacy saved view without pose normalizes cleanly with no pose property
  const legacy = { ...withPose };
  delete legacy.pose;
  const legacyDecoded = decodeViewState(encodeViewState(legacy));
  assert.equal('pose' in legacyDecoded, false);
});
