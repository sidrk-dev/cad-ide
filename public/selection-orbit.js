import { Quaternion, Vector3 } from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

export class SelectionOrbit extends OrbitControls {
  pivot = null;
  inverse = new Quaternion();
  offset = new Vector3();
  correction = new Vector3();

  // Explicit fit/preset transitions already supply both camera and target.
  updateView() {
    return super.update();
  }

  update(dt) {
    if (!this.pivot) return super.update(dt);

    const camera = this.object;
    // OrbitControls always looks at its target. Keep that target on the
    // sightline at the selection's depth so picking never changes framing.
    const forward = camera.getWorldDirection(this.offset);
    const depth = this.correction.subVectors(this.pivot, camera.position).dot(forward);
    if (depth <= 0) return super.update(dt);
    this.target.copy(camera.position).addScaledVector(forward, depth);

    // Rotate and scale the off-axis offset along with the camera. Translating
    // both endpoints preserves pan and keeps the pivot at its screen pixel.
    this.offset.subVectors(this.target, this.pivot);
    this.correction.copy(this.offset).applyQuaternion(this.inverse.copy(camera.quaternion).invert());
    const zoom = camera.zoom;
    const changed = super.update(dt);
    const scale = camera.isOrthographicCamera
      ? zoom / camera.zoom
      : camera.position.distanceTo(this.target) / depth;
    this.correction.applyQuaternion(camera.quaternion).multiplyScalar(scale).sub(this.offset);
    camera.position.add(this.correction);
    this.target.add(this.correction);
    return changed;
  }
}
