// Only free spans and the guide, block and wrist wraps are exposed.
// Reel windings and buried anchors remain part of the manufacturing CAD.
import { Color, CylinderGeometry, InstancedMesh, Matrix4, MeshBasicMaterial, Quaternion, Vector3 } from 'three';
import { deriveU, reelTurn } from './kinematics.js';

const DEG = Math.PI / 180;
const TURN = Math.PI * 2;
const STEP = 3 * DEG;

function arc(points, a, b, fn) {
  const steps = Math.max(1, Math.ceil(Math.abs(b - a) / STEP));
  for (let i = 0; i <= steps; i++) points.push(fn(a + (b - a) * i / steps));
}

function tangent(a, b) {
  const dy = b.center.y - a.center.y;
  const dz = b.center.z - a.center.z;
  return Math.atan2(dy, dz) + Math.asin((a.radius - b.radius) / Math.hypot(dy, dz));
}

export function cablePaths(pose, c, frames) {
  const rig = c.cords;
  const result = {};
  if (!rig || !frames) return result;
  const q = pose.q * DEG;
  const yaw = pose.side * DEG;
  const pitch = deriveU(pose) * DEG;
  const elbow = reelTurn(pose.f, c) * DEG;
  for (const [name, line] of Object.entries(rig.routes)) {
    const drive = name.startsWith('Elbow');
    const rotation = drive ? elbow : pitch + (name.startsWith('Yaw') ? yaw : 0);
    const start = new Vector3(...line.start).applyMatrix4(frames[2]);
    start.x += rotation * (drive ? rig.elbowAdvance : rig.wristAdvance);
    const points = [start];
    const wheels = line.wheels.map(([group,x,y,z,radius]) => ({
      center: new Vector3(x,y,z).applyMatrix4(frames[group]), radius,
    }));
    // Signed radii choose the inside or outside common tangent. Axial
    // staggering only changes fleet, never the planar wrap direction.
    let enter = q + line.entry;
    for (let i = 0; i < wheels.length; i++) {
      const { center, radius } = wheels[i];
      const exit = i + 1 < wheels.length ? tangent(wheels[i], wheels[i+1])
        : line.exit + q + (drive ? 0 : pose.f * DEG + rotation);
      const sign = Math.sign(radius);
      const sweep = ((sign * (exit - enter)) % TURN + TURN) % TURN;
      arc(points, enter, enter + sign * sweep, a =>
        new Vector3(center.x, center.y - radius * Math.cos(a), center.z + radius * Math.sin(a)));
      enter = exit;
    }
    if (drive) points.push(new Vector3(...line.end).applyMatrix4(frames[2]));
    result[name] = points;
  }
  for (const [i, sign] of [1,-1].entries()) {
    const tag = sign === 1 ? '+' : '-';
    result['Shoulder' + tag] = rig.shoulder[i].map(([x,y,z]) =>
      new Vector3(x + q * rig.shoulderAdvance, y, z));
    const r = sign * rig.toolRadius;
    const points = [];
    const {wristX:x,wristY:y,wristZ:z} = c;
    arc(points, -sign * Math.PI/2 - yaw, 0, a =>
      new Vector3(x+r, y+r*Math.cos(a), z+r*Math.sin(a)).applyMatrix4(frames[10]));
    arc(points, 0, sign * Math.PI/2 - yaw, a =>
      new Vector3(x+r*Math.cos(a), y+r, z+rig.toolRise+r*Math.sin(a)).applyMatrix4(frames[10]));
    result['Tool' + tag] = points;
  }
  return result;
}

const colors = {
  Shoulder: new Color(0xe99546), Elbow: new Color(0xe99546),
  Pitch: new Color(0x0cc7ad), Yaw: new Color(0x4294ff), Tool: new Color(0x4294ff),
};

const wireColors = { Power: new Color(0xff5661), Signal: new Color(0xae84ff) };

// Each arc belongs to the link before its own joint. Its two ends must
// follow the fixed cable paths attached to the parent and child frames.
export function wiringPaths(pose, c, frames) {
  if (!c?.wiring || !frames) return [];
  const angles = { ...pose, u: deriveU(pose) };
  return c.wiring.spans.map(span => {
    const {paths, axis, start, group} = span;
    const k = axis ? Math.max(0,Math.min(paths.length-1,(angles[axis]-start)/c.wiring.step)) : 0;
    const a = paths[Math.floor(k)], b = paths[Math.ceil(k)], t = k-Math.floor(k);
    const points = [];
    const coord = j => a[j] + t*(b[j]-a[j]);
    for (let j=0; j<a.length; j+=3) {
      points.push(new Vector3(coord(j),coord(j+1),coord(j+2)).applyMatrix4(frames[group]));
    }
    return {lane:span.lane, name:span.name, reserve:span.reserve, radius:span.radius, points, color:wireColors[span.lane]};
  });
}

export function worktopClearance(paths, height) {
  let worst = {margin: Infinity};
  for (const path of paths) {
    const required = path.reserve;
    for (const point of path.points) {
      const gap = point.z - path.radius - height;
      if (gap-required < worst.margin) worst = {lane:path.lane, name:path.name, gap, margin:gap-required};
    }
  }
  return worst;
}

// Render nominal Ø2 mm cords in one draw. Keep them out of part picking,
// measurements, counts and CAD exports. Reuse buffers across animation frames.
export function createCordOverlay(scene, panel, checkbox, wireNote = null) {
  const mesh = new InstancedMesh(new CylinderGeometry(1, 1, 1, 8, 1, true), new MeshBasicMaterial(), 4096);
  mesh.visible = false;
  mesh.frustumCulled = false;
  mesh.raycast = () => {};
  scene.add(mesh);
  const dy = new Vector3(0,1,0);
  const dir = new Vector3(), mid = new Vector3(), scale = new Vector3(1,1,1);
  const turn = new Quaternion(), matrix = new Matrix4();
  let ready = false;
  let radius = 1;
  let overrides = {};

  function update(pose, constants, frames) {
    ready = false;
    mesh.visible = false;
    panel.hidden = !(wireNote ? constants?.wiring : constants?.cords);
    if (wireNote) wireNote.hidden = true;
    if (panel.hidden || !checkbox.checked || !frames) return;
    const runs = wireNote ? wiringPaths(pose, constants, frames) :
      Object.entries(cablePaths(pose, constants, frames)).map(([key, points]) =>
        ({points, color:overrides[key] || colors[key.slice(0,-1)], radius}));
    if (wireNote) {
      const {name, gap, margin} = worktopClearance(runs, constants.wiring.worktop);
      // Round the preview conservatively. The offline sweep uses the full curves.
      const near = margin < .25;
      wireNote.classList.toggle('tight', near);
      wireNote.textContent = (near ? 'Worktop clearance low · ' : 'Worktop gap ≈ ') +
        gap.toFixed(1) + ' mm · ' + name;
    }
    let n = 0;
    for (const {points, color, radius:width} of runs) {
      for (let i=1; i<points.length; i++) {
        const a = points[i-1], b = points[i];
        dir.subVectors(b, a);
        const length = dir.length();
        if (!Number.isFinite(length) || n >= mesh.instanceMatrix.count) return;
        if (length < 1e-6) continue;
        scale.set(width, length, width);
        turn.setFromUnitVectors(dy, dir.normalize());
        mid.lerpVectors(a, b, .5);
        mesh.setMatrixAt(n, matrix.compose(mid, turn, scale));
        mesh.setColorAt(n++, color);
      }
    }
    mesh.count = n;
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    ready = true;
  }
  return {
    update,
    // Display-only thickness (mm radius) for presentations; the nominal cord is Ø2.
    setRadius(r) { radius = Number.isFinite(r) && r > 0 ? r : 1; },
    // Display-only colour per route, e.g. { 'Pitch+': '#e5484d' }; {} restores the defaults.
    setColors(map) { overrides = Object.fromEntries(Object.entries(map || {}).map(([k, v]) => [k, new Color(v)])); },
    clip(planes) { mesh.material.clippingPlanes = planes; },
    display(exploded) {
      mesh.visible = ready && !exploded;
      if (wireNote) wireNote.hidden = !mesh.visible;
      if (checkbox.disabled === exploded && panel.title) return;
      checkbox.disabled = exploded;
      panel.title = exploded ? 'Reset explode to see the assembled cables' :
        wireNote ? 'Preview of the electrical bundle envelopes at zero base yaw. The gap is to the worktop only.' :
          'Exposed 2 mm cable paths, with reel windings hidden';
    },
  };
}
