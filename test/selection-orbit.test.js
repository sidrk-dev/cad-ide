import test from 'node:test';
import assert from 'node:assert/strict';
import { OrthographicCamera, PerspectiveCamera, Vector3 } from 'three';
import { SelectionOrbit } from '../public/selection-orbit.js';

for (const camera of [new PerspectiveCamera(45, 1), new OrthographicCamera(-5, 5, 5, -5)]) {
  test(camera.type + ' keeps an off-center selection fixed during orbit and zoom', () => {
    camera.up.set(0, 0, 1);
    camera.position.set(10, -12, 5);
    const controls = new SelectionOrbit(camera);
    controls.enableDamping = true;
    const pivot = new Vector3(3, 1, 2);
    const screen = () => {
      camera.updateMatrixWorld();
      return pivot.clone().project(camera).setZ(0);
    };
    const start = screen();
    const before = camera.position.clone();
    controls.pivot = pivot;
    controls.update();
    assert.ok(camera.position.distanceTo(before) < 1e-9);
    controls.rotateLeft(1.2);
    controls.rotateUp(0.35);
    for (let i = 0; i < 200; i++) {
      controls.update();
      assert.ok(screen().distanceTo(start) < 1e-8);
    }
    assert.ok(camera.position.distanceTo(before) > 1);
    controls.dollyIn(0.6);
    assert.ok(screen().distanceTo(start) < 1e-8);
    controls.pivot = null;
    controls.rotateLeft(0.8);
    assert.ok(screen().distanceTo(start) > 1e-4);
  });
}
