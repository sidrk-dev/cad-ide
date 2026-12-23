import { createCordOverlay } from './cords.js';
import { catchUp } from './live-parts.js';
import * as THREE from 'three';
import { createBomPanel } from './bom.js';
import { createPartHistory, renderDeltaCard, computeMeshDeviationColors } from './part-history.js';
import { createMeasureController, formatMeasurementSummary } from './measure.js';
import { createRobotPanelController } from './robot-panel.js';
import { computeForwardKinematics, computeMeshTransforms } from '../lib/robot-kinematics.mjs';
import { createBookmarksController } from './bookmarks.js';
import { createVerifyPanel, formatFindingValue, formatPose } from './verify.js';
import { createCommandPalette } from './command-palette.js';
import { mountEarlierWork } from './earlier-work.js';
import { isOtherProject, onOtherProject, projectFetch, projectKey, setProject } from './project-store.js';
import { createBuildBar } from './build-bar.js';
import { EXPLODE_MODES, createExplodeController } from './explode.js';
import { createPrintabilityController } from './printability.js';
import { createPartIdentityController } from './part-identity.js';
import {
  HOME_POSE,
  computeR8GroupMatrices,
  createPosePanel,
  normalizePose,
} from './kinematics.js';
import { SelectionOrbit } from './selection-orbit.js';
import { createPartStudio } from './part-studio.js';
import { mountDesignPanel } from './design-panel.js';
import { mountFlatView } from './flat-view.js';
import { mountPartMaker } from './part-maker.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { STLLoader } from 'three/addons/loaders/STLLoader.js';
import { OBJLoader } from 'three/addons/loaders/OBJLoader.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { PLYLoader } from 'three/addons/loaders/PLYLoader.js';
import { ThreeMFLoader } from 'three/addons/loaders/3MFLoader.js';

// ============================================================================
// Theme Management (FretFlow + Portfolio Light / Dark Editorial Palette)
// ============================================================================
const THEME_PALETTES = {
  light: {
    gridMajor: 0xb0aba0,
    gridMinor: 0xd8d4ca,
    gridOpacity: 0.72,
    edgeColor: 0x171613,
    edgeOpacity: 0.55,
    selectColor: '#0d6960',
    selectEmissive: '#0a4f48',
    hoverEmissive: '#0d6960',
    liveColor: '#0d6960',
    gitColor: '#b45309',
    ghostColor: '#9333ea',
    ghostEmissive: '#6b21a8',
    cutInterior: '#1f5c55',
    boxHelper: 0x0d6960,
    pinColor: 0x0d6960,
    measureColor: 0xb45309,
    axisX: '#c2410c',
    axisY: '#0d6960',
    axisZ: '#0369a1',
    bgGradTop: '#f7f6f2',
    bgGradBot: '#e7e4dc',
    exposure: 1.06,
    envIntensity: 0.78,
    hemiSky: 0xfffdf8,
    hemiGround: 0xcfc9bc,
    hemiIntensity: 0.95,
  },
  dark: {
    gridMajor: 0x3b3933,
    gridMinor: 0x24231f,
    gridOpacity: 0.55,
    edgeColor: 0x0b0b0a,
    edgeOpacity: 0.72,
    selectColor: '#38d9c5',
    selectEmissive: '#0d6960',
    hoverEmissive: '#38d9c5',
    liveColor: '#38d9c5',
    gitColor: '#f59e0b',
    ghostColor: '#e879f9',
    ghostEmissive: '#86198f',
    cutInterior: '#225e57',
    boxHelper: 0x38d9c5,
    pinColor: 0x38d9c5,
    measureColor: 0xfdba74,
    axisX: '#fb923c',
    axisY: '#38d9c5',
    axisZ: '#38bdf8',
    bgGradTop: '#201f1c',
    bgGradBot: '#111110',
    exposure: 1.08,
    envIntensity: 0.62,
    hemiSky: 0xe8e4da,
    hemiGround: 0x272622,
    hemiIntensity: 0.75,
  },
};

function resolveTheme() {
  let stored = null;
  try { stored = localStorage.getItem('color-scheme'); } catch {}
  if (stored === 'light' || stored === 'dark') return stored;
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function getPalette() {
  return THEME_PALETTES[state.theme] || THEME_PALETTES.dark;
}

// ============================================================================
// State
// ============================================================================
const state = {
  theme: resolveTheme(),
  models: [],
  currentModelId: null,
  currentModelMeta: null,
  parts: new Map(),
  partOrder: [],
  groups: [],
  collapsedGroups: new Set(),
  selectedIds: new Set(),
  hoveredId: null,
  lastClickPoint: null,
  lastClickPartId: null,

  // View & display
  upAxis: 'Z',
  projection: 'persp',
  renderMode: 'shaded',
  showFasteners: true,
  highlightChanged: false,
  showBeforeGhost: false,
  showDiffHeatmap: false,
  explodeFactor: 0,
  renderDirty: true,
  projectConfig: null,

  // Kinematic pose rig
  kinematics: null,
  pose: { ...HOME_POSE },

  // Smooth camera transition
  camAnim: null,

  // Filtering
  searchQuery: '',
  filterMode: 'all',
  flatList: false,

  // Section planes
  section: {
    x: { enabled: false, value: 0, flip: false, min: -100, max: 100 },
    y: { enabled: false, value: 0, flip: false, min: -100, max: 100 },
    z: { enabled: false, value: 0, flip: false, min: -100, max: 100 },
    face: { enabled: false, arming: false, point: null, normal: null, label: '' },
    showHelpers: true,
    tintInterior: true,
  },

  // Realtime & Change tracking
  sse: null,
  liveModifiedIds: new Set(),
  liveAddedIds: new Set(),
  activityLog: [],
  lastUpdatedIds: [],

  // Measure tool
  measureMode: false,
  measureModeName: 'distance',
  measurePoints: [],

  // Change requests queue
  requests: [],

  // Assembly bounds
  bounds: new THREE.Box3(),
  center: new THREE.Vector3(),
  radius: 100,

  // Triad hit targets
  triadHandles: [],
  triadHover: null,
};

const sharedUniforms = {
  uTintInterior: { value: 1.0 },
  uCutColor: { value: new THREE.Color(getPalette().cutInterior) },
};

const stlLoader = new STLLoader();
const objLoader = new OBJLoader();
const gltfLoader = new GLTFLoader();
const plyLoader = new PLYLoader();
const threeMfLoader = new ThreeMFLoader();

// ============================================================================
// Three.js Scene Setup
// ============================================================================
const canvas = document.getElementById('canvas3d');
const viewportWrap = document.getElementById('viewport-wrap');
const triadCanvas = document.getElementById('triad-canvas');
const triadCtx = triadCanvas.getContext('2d');

const renderer = new THREE.WebGLRenderer({
  canvas,
  antialias: true,
  alpha: true,
  preserveDrawingBuffer: false,
  powerPreference: 'high-performance',
});
renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = getPalette().exposure;
renderer.localClippingEnabled = true;

const scene = new THREE.Scene();

const pmrem = new THREE.PMREMGenerator(renderer);
const roomEnv = new RoomEnvironment();
scene.environment = pmrem.fromScene(roomEnv, 0.04).texture;
scene.environmentIntensity = getPalette().envIntensity;
roomEnv.dispose();
pmrem.dispose();

const hemiLight = new THREE.HemisphereLight(
  getPalette().hemiSky,
  getPalette().hemiGround,
  getPalette().hemiIntensity
);
scene.add(hemiLight);

const keyLight = new THREE.DirectionalLight(0xfffdf8, 1.32);
keyLight.position.set(420, -540, 740);
scene.add(keyLight);

const fillLight = new THREE.DirectionalLight(0xc2dcd8, 0.52);
fillLight.position.set(-500, 360, 300);
scene.add(fillLight);

const rimLight = new THREE.DirectionalLight(0xf6f4ee, 0.44);
rimLight.position.set(120, 580, -340);
scene.add(rimLight);

const perspCamera = new THREE.PerspectiveCamera(38, 1, 0.5, 20000);
const orthoCamera = new THREE.OrthographicCamera(-200, 200, 200, -200, -10000, 20000);
let activeCamera = perspCamera;
perspCamera.up.set(0, 0, 1);
orthoCamera.up.set(0, 0, 1);

const controls = new SelectionOrbit(activeCamera, canvas);
controls.enableDamping = true;
controls.dampingFactor = 0.085;
controls.screenSpacePanning = true;
controls.minDistance = 2;
controls.maxDistance = 14000;
controls.addEventListener('start', () => { state.camAnim = null; requestRender(); });
controls.addEventListener('change', () => { requestRender(); });

function requestRender() {
  state.renderDirty = true;
}

const assemblyRoot = new THREE.Group();
scene.add(assemblyRoot);
const ghostRoot = new THREE.Group();
scene.add(ghostRoot);
const helperRoot = new THREE.Group();
scene.add(helperRoot);
const measureRoot = new THREE.Group();
scene.add(measureRoot);

const poseGroups = new Map(); // groupIndex (0..16) or 'link:<id>' -> THREE.Group
const ghostPoseGroups = new Map(); // groupIndex (0..16) or 'link:<id>' -> THREE.Group
let currentPoseMatrices = null;
let robotPose = null; // { partToLink, matrices } of a robot model (robot.kinematics.json or URDF)
const showCords = document.getElementById('show-cords');
const cords = createCordOverlay(scene, document.getElementById('pose-cords'), showCords);
const showWires = document.getElementById('show-wires');
const wiring = createCordOverlay(scene, document.getElementById('pose-wires'), showWires,
  document.getElementById('wire-fit'));
function refreshCords() {
  wiring.update(state.pose, state.kinematics?.constants, currentPoseMatrices);
  cords.update(state.pose, state.kinematics?.constants, currentPoseMatrices);
  requestRender();
}
showCords.addEventListener('change', refreshCords);
showWires.addEventListener('change', refreshCords);

function linkOfPart(meta) {
  if (!robotPose) return null;
  const { partToLink } = robotPose;
  return partToLink[meta.name] || partToLink[meta.id] || partToLink[meta.file] || null;
}

function getPoseGroup(meta, isGhost = false) {
  const root = isGhost ? ghostRoot : assemblyRoot;
  const link = linkOfPart(meta);
  const idx = meta.groupIndex;
  const key = link ? `link:${link}` : Number.isInteger(idx) && idx >= 0 && idx < 17 ? idx : null;
  if (key === null) return root;
  const map = isGhost ? ghostPoseGroups : poseGroups;
  let g = map.get(key);
  if (!g) {
    g = new THREE.Group();
    g.name = `${isGhost ? 'ghost_' : ''}pose_group_${key}`;
    g.matrixAutoUpdate = false;
    if (link) {
      g.matrix.fromArray(robotPose.matrices[link]);
    } else if (currentPoseMatrices && currentPoseMatrices[key]) {
      g.matrix.copy(currentPoseMatrices[key]);
    } else {
      g.matrix.identity();
    }
    g.matrixWorldNeedsUpdate = true;
    root.add(g);
    g.updateMatrixWorld(true);
    map.set(key, g);
  }
  return g;
}

function attachMeshToPoseGroup(mesh, meta, isGhost = false) {
  const target = getPoseGroup(meta, isGhost);
  if (mesh.parent !== target) {
    target.add(mesh);
  }
}

// Called by the Robot panel for every new robot and joint position.
function setRobotPose(robot, pose) {
  if (state.kinematics?.type === 'daedalus-r8') robot = null; // this model has its own pose panel
  if (!robot && !robotPose) return;
  try {
    robotPose = robot
      ? { partToLink: computeForwardKinematics(robot, pose).partToLink, matrices: computeMeshTransforms(robot, pose) }
      : null;
  } catch (err) {
    console.warn('Robot pose failed:', err);
    robotPose = null;
  }
  for (const rec of state.parts.values()) {
    attachMeshToPoseGroup(rec.mesh, rec.meta, false);
    if (rec.ghostMesh) attachMeshToPoseGroup(rec.ghostMesh, rec.meta, true);
  }
  placeLinkGroups();
  applyExplodeAll();
  requestRender();
}

function placeLinkGroups() {
  for (const map of [poseGroups, ghostPoseGroups]) {
    for (const [key, g] of map) {
      const m = typeof key === 'string' && robotPose?.matrices[key.slice(5)];
      if (!m) continue;
      g.matrix.fromArray(m);
      g.matrixWorldNeedsUpdate = true;
    }
  }
  assemblyRoot.updateMatrixWorld(true);
  ghostRoot.updateMatrixWorld(true);
}

function resetPoseGroups() {
  currentPoseMatrices = null;
  for (const g of poseGroups.values()) {
    g.matrix.identity();
    g.matrixWorldNeedsUpdate = true;
  }
  for (const g of ghostPoseGroups.values()) {
    g.matrix.identity();
    g.matrixWorldNeedsUpdate = true;
  }
  placeLinkGroups();
}

function applyPoseToScene() {
  if (state.kinematics?.type === 'daedalus-r8' && state.kinematics.constants) {
    try {
      const mats = computeR8GroupMatrices(state.pose, state.kinematics.constants);
      currentPoseMatrices = mats;
      for (let i = 0; i < mats.length; i++) {
        const pg = poseGroups.get(i);
        if (pg) {
          pg.matrix.copy(mats[i]);
          pg.matrixWorldNeedsUpdate = true;
        }
        const gpg = ghostPoseGroups.get(i);
        if (gpg) {
          gpg.matrix.copy(mats[i]);
          gpg.matrixWorldNeedsUpdate = true;
        }
      }
      assemblyRoot.updateMatrixWorld(true);
      ghostRoot.updateMatrixWorld(true);
    } catch (err) {
      console.warn('Pose compute failed:', err);
      resetPoseGroups();
    }
  } else {
    resetPoseGroups();
  }
  refreshCords();
  applyExplodeAll();
}

function setPose(nextPose, { openPanel = false, fromAnim = false } = {}) {
  const normalized = normalizePose(nextPose);
  const changed =
    normalized.q !== state.pose.q ||
    normalized.f !== state.pose.f ||
    normalized.w !== state.pose.w ||
    normalized.side !== state.pose.side;

  state.pose = normalized;
  applyPoseToScene();

  if (changed) {
    state.lastClickPoint = null;
    clickPin.visible = false;
  }
  if (openPanel && state.kinematics?.type === 'daedalus-r8') {
    switchRightTab('pose');
  }
  emitPoseChanged({ pose: { ...state.pose }, fromAnim });
}

let gridHelper = null;
function rebuildGrid() {
  if (gridHelper) {
    scene.remove(gridHelper);
    gridHelper.geometry?.dispose();
    gridHelper.material?.dispose();
  }
  const pal = getPalette();
  const size = Math.max(200, Math.ceil((state.radius * 3) / 100) * 100);
  const divisions = Math.min(80, Math.max(10, Math.round(size / 25)));
  gridHelper = new THREE.GridHelper(size, divisions, pal.gridMajor, pal.gridMinor);
  if (state.upAxis === 'Z') {
    gridHelper.rotation.x = Math.PI / 2;
    const minZ = isFinite(state.bounds.min.z) ? state.bounds.min.z : 0;
    gridHelper.position.set(state.center.x || 0, state.center.y || 0, minZ - 0.5);
  } else {
    const minY = isFinite(state.bounds.min.y) ? state.bounds.min.y : 0;
    gridHelper.position.set(state.center.x || 0, minY - 0.5, state.center.z || 0);
  }
  gridHelper.material.transparent = true;
  gridHelper.material.opacity = pal.gridOpacity;
  scene.add(gridHelper);
}

// Section clipping planes & visual gizmos
const clipPlanes = {
  x: new THREE.Plane(new THREE.Vector3(-1, 0, 0), 0),
  y: new THREE.Plane(new THREE.Vector3(0, -1, 0), 0),
  z: new THREE.Plane(new THREE.Vector3(0, 0, -1), 0),
};
const faceClipPlane = new THREE.Plane(new THREE.Vector3(0, 0, -1), 0);
const faceSectionGizmo = (() => {
  const g = new THREE.Group();
  const planeGeo = new THREE.PlaneGeometry(1, 1);
  const fillMat = new THREE.MeshBasicMaterial({
    color: 0x14b8a6,
    transparent: true,
    opacity: 0.08,
    side: THREE.DoubleSide,
    depthWrite: false,
  });
  const borderMat = new THREE.LineBasicMaterial({ color: 0x14b8a6, transparent: true, opacity: 0.78 });
  g.add(new THREE.Mesh(planeGeo, fillMat), new THREE.LineSegments(new THREE.EdgesGeometry(planeGeo), borderMat));
  g.visible = false;
  helperRoot.add(g);
  return g;
})();
const sectionGizmos = {};
{
  const specs = [
    { axis: 'x', color: 0xea580c, rot: [0, Math.PI / 2, 0] },
    { axis: 'y', color: 0x0d9488, rot: [Math.PI / 2, 0, 0] },
    { axis: 'z', color: 0x0284c7, rot: [0, 0, 0] },
  ];
  for (const s of specs) {
    const g = new THREE.Group();
    const planeGeo = new THREE.PlaneGeometry(1, 1);
    const fillMat = new THREE.MeshBasicMaterial({
      color: s.color,
      transparent: true,
      opacity: 0.08,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    const fill = new THREE.Mesh(planeGeo, fillMat);
    const borderGeo = new THREE.EdgesGeometry(planeGeo);
    const borderMat = new THREE.LineBasicMaterial({ color: s.color, transparent: true, opacity: 0.7 });
    const border = new THREE.LineSegments(borderGeo, borderMat);
    g.add(fill, border);
    g.rotation.set(...s.rot);
    g.visible = false;
    helperRoot.add(g);
    sectionGizmos[s.axis] = g;
  }
}

const selectionBoxHelper = new THREE.Box3Helper(new THREE.Box3(), getPalette().boxHelper);
selectionBoxHelper.visible = false;
helperRoot.add(selectionBoxHelper);

const clickPin = new THREE.Mesh(
  new THREE.SphereGeometry(1.6, 16, 16),
  new THREE.MeshBasicMaterial({ color: getPalette().pinColor, depthTest: false })
);
clickPin.renderOrder = 999;
clickPin.visible = false;
helperRoot.add(clickPin);

function getActiveClipPlanes() {
  const active = [];
  for (const axis of ['x', 'y', 'z']) {
    if (state.section[axis].enabled) active.push(clipPlanes[axis]);
  }
  if (state.section.face.enabled) active.push(faceClipPlane);
  return active;
}

// ============================================================================
// Apply Theme Across DOM + Three.js Scene
// ============================================================================
function syncThemeUI() {
  const isDark = state.theme === 'dark';
  const sun = document.getElementById('icon-sun');
  const moon = document.getElementById('icon-moon');
  const lbl = document.getElementById('theme-label');
  if (sun && moon && lbl) {
    sun.classList.toggle('hidden', !isDark);
    moon.classList.toggle('hidden', isDark);
    lbl.textContent = isDark ? 'light' : 'dark';
  }

  const pal = getPalette();
  renderer.toneMappingExposure = pal.exposure;
  scene.environmentIntensity = pal.envIntensity;
  hemiLight.color.setHex(pal.hemiSky);
  hemiLight.groundColor.setHex(pal.hemiGround);
  hemiLight.intensity = pal.hemiIntensity;
  sharedUniforms.uCutColor.value.set(pal.cutInterior);
  selectionBoxHelper.material.color.setHex(pal.boxHelper);
  clickPin.material.color.setHex(pal.pinColor);

  for (const rec of state.parts.values()) {
    if (rec.edges) {
      rec.edges.material.color.setHex(pal.edgeColor);
      rec.edges.material.opacity = pal.edgeOpacity;
    }
    if (rec.ghostMesh) {
      rec.ghostMesh.material.color.set(pal.ghostColor);
      rec.ghostMesh.material.emissive.set(pal.ghostEmissive);
    }
  }
  rebuildGrid();
  applyAllVisuals();
}

function toggleTheme() {
  const target = state.theme === 'dark' ? 'light' : 'dark';
  const sys = window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  const meta = document.querySelector('meta[name="color-scheme"]');
  try {
    if (target === sys) {
      localStorage.removeItem('color-scheme');
      if (meta) meta.setAttribute('content', 'light dark');
      document.documentElement.removeAttribute('data-theme');
    } else {
      localStorage.setItem('color-scheme', target);
      if (meta) meta.setAttribute('content', target);
      document.documentElement.setAttribute('data-theme', target);
    }
  } catch {
    document.documentElement.setAttribute('data-theme', target);
  }
  state.theme = target;
  syncThemeUI();
}

window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
  state.theme = resolveTheme();
  syncThemeUI();
});

// ============================================================================
// Materials & Cross-Section Shader Patch
// ============================================================================
function createPartMaterial(meta) {
  const matType = meta.material || 'default';
  let roughness = 0.52;
  let metalness = 0.12;
  if (matType === 'metal') { roughness = 0.34; metalness = 0.72; }
  else if (matType === 'chrome') { roughness = 0.20; metalness = 0.88; }
  else if (matType === 'dark_metal') { roughness = 0.44; metalness = 0.55; }
  else if (matType === 'carbon') { roughness = 0.42; metalness = 0.22; }
  else if (matType === 'dark') { roughness = 0.58; metalness = 0.08; }
  else if (matType === 'printed' || matType === 'light') { roughness = 0.62; metalness = 0.04; }
  else if (matType === 'pcb') { roughness = 0.40; metalness = 0.15; }

  const mat = new THREE.MeshStandardMaterial({
    color: new THREE.Color(meta.color || '#8aa2b8'),
    roughness,
    metalness,
    side: THREE.DoubleSide,
    clipShadows: true,
  });

  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uTintInterior = sharedUniforms.uTintInterior;
    shader.uniforms.uCutColor = sharedUniforms.uCutColor;
    shader.fragmentShader =
      'uniform float uTintInterior;\nuniform vec3 uCutColor;\n' + shader.fragmentShader;
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <opaque_fragment>',
      `if (!gl_FrontFacing && uTintInterior > 0.5) {
        outgoingLight = mix(outgoingLight * 0.42, uCutColor, 0.72);
      }
      #include <opaque_fragment>`
    );
  };
  mat.customProgramCacheKey = () => 'cad_section_interior_v1';
  return mat;
}

function createGhostMaterial() {
  const pal = getPalette();
  return new THREE.MeshStandardMaterial({
    color: new THREE.Color(pal.ghostColor),
    emissive: new THREE.Color(pal.ghostEmissive),
    emissiveIntensity: 0.42,
    roughness: 0.45,
    metalness: 0.1,
    transparent: true,
    opacity: 0.34,
    side: THREE.DoubleSide,
    depthWrite: false,
    clippingPlanes: getActiveClipPlanes(),
  });
}

// ============================================================================
// Part Record & Geometry Loading
// ============================================================================
function normalizeGeometry(raw) {
  if (raw && raw.isBufferGeometry) {
    // Some exporters write no normals, or zeros; a surface without a direction would be drawn black.
    const normals = raw.attributes.normal;
    let usable = Boolean(normals);
    for (let i = 0; usable && i < normals.count; i += 1) {
      const length = Math.hypot(normals.getX(i), normals.getY(i), normals.getZ(i));
      usable = length > 0.5 && length < 2;
    }
    if (!usable) raw.computeVertexNormals();
    raw.computeBoundingBox();
    raw.computeBoundingSphere();
    return raw;
  }
  return null;
}

async function fetchGeometry(url, format) {
  const resp = await fetch(url, { cache: 'no-store' });
  if (!resp.ok) throw new Error(`HTTP ${resp.status} for ${url}`);
  const fmt = (format || '').toLowerCase();

  if (fmt === 'stl') {
    return normalizeGeometry(stlLoader.parse(await resp.arrayBuffer()));
  }
  if (fmt === 'ply') {
    return normalizeGeometry(plyLoader.parse(await resp.arrayBuffer()));
  }
  if (fmt === 'obj') {
    const obj = objLoader.parse(await resp.text());
    const geoms = [];
    obj.traverse(c => { if (c.isMesh && c.geometry) geoms.push(c.geometry); });
    return geoms[0] ? normalizeGeometry(geoms[0]) : null;
  }
  if (fmt === 'glb' || fmt === 'gltf') {
    const buf = await resp.arrayBuffer();
    return await new Promise((resolve, reject) => {
      gltfLoader.parse(buf, '', (gltf) => {
        const meshes = [];
        gltf.scene.updateMatrixWorld(true);
        gltf.scene.traverse(c => {
          if (c.isMesh && c.geometry) {
            const g = c.geometry.clone();
            g.applyMatrix4(c.matrixWorld);
            meshes.push({ name: c.name || 'Mesh', geometry: normalizeGeometry(g) });
          }
        });
        resolve({ multiMeshes: meshes });
      }, reject);
    });
  }
  if (fmt === '3mf') {
    const group = threeMfLoader.parse(await resp.arrayBuffer());
    const meshes = [];
    group.updateMatrixWorld(true);
    group.traverse(c => {
      if (c.isMesh && c.geometry) {
        const g = c.geometry.clone();
        g.applyMatrix4(c.matrixWorld);
        meshes.push({ name: c.name || 'Mesh', geometry: normalizeGeometry(g) });
      }
    });
    return { multiMeshes: meshes };
  }
  return null;
}

function disposeGhostMesh(rec) {
  if (!rec?.ghostMesh) return;
  rec.ghostMesh.parent?.remove(rec.ghostMesh);
  rec.ghostMesh.material?.dispose();
  rec.ghostMesh = null;
}

function addOrUpdatePartMesh(partMeta, geometry, isLiveUpdate = false) {
  partHistory.record(partMeta.id, geometry, { isLive: isLiveUpdate });
  let rec = state.parts.get(partMeta.id);

  if (rec) {
    if (isLiveUpdate && rec.mesh.geometry) {
      const oldPrev = rec.prevGeometry;
      const nextPrev = rec.mesh.geometry;
      if (rec.ghostMesh && oldPrev && rec.ghostMesh.geometry === oldPrev) {
        rec.ghostMesh.geometry = nextPrev;
      }
      if (oldPrev) oldPrev.dispose();
      rec.prevGeometry = nextPrev;
      rec.prevSource = 'live';
    } else if (rec.mesh.geometry) {
      rec.mesh.geometry.dispose();
    }
    const prevGroupIndex = rec.meta.groupIndex;
    rec.meta = { ...rec.meta, ...partMeta };
    if (rec._heatmapActive) {
      rec._heatmapActive = false;
      rec._origColorAttr = null;
      rec.material.vertexColors = Boolean(rec._origVertexColors);
      rec.material.needsUpdate = true;
    }
    rec.mesh.geometry = geometry;
    if (prevGroupIndex !== rec.meta.groupIndex) {
      attachMeshToPoseGroup(rec.mesh, rec.meta, false);
      if (rec.ghostMesh) attachMeshToPoseGroup(rec.ghostMesh, rec.meta, true);
    }
    rec.bbox = geometry.boundingBox ? geometry.boundingBox.clone() : new THREE.Box3().setFromObject(rec.mesh);
    rec.center = rec.bbox.getCenter(new THREE.Vector3());
    rec.size = rec.bbox.getSize(new THREE.Vector3());

    if (rec.edges) {
      rec.mesh.remove(rec.edges);
      rec.edges.geometry?.dispose();
      rec.edges.material?.dispose();
      rec.edges = null;
      if (state.renderMode === 'edges') attachEdges(rec);
    }
    if (state.showBeforeGhost) refreshGhostForPart(rec);
    if (isLiveUpdate) rec.flashUntil = performance.now() + 2600;
    applyPartVisual(rec);
    applyExplodeForPart(rec);
    return rec;
  }

  const material = createPartMaterial(partMeta);
  material.clippingPlanes = getActiveClipPlanes();
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = partMeta.name;
  mesh.userData.partId = partMeta.id;
  attachMeshToPoseGroup(mesh, partMeta, false);

  const bbox = geometry.boundingBox ? geometry.boundingBox.clone() : new THREE.Box3().setFromObject(mesh);
  const center = bbox.getCenter(new THREE.Vector3());
  const size = bbox.getSize(new THREE.Vector3());

  rec = {
    id: partMeta.id,
    meta: partMeta,
    mesh,
    material,
    baseColor: new THREE.Color(partMeta.color || '#8aa2b8'),
    tintColor: null,
    edges: null,
    bbox,
    center,
    size,
    visible: true,
    ghosted: false,
    prevGeometry: null,
    prevSource: null,
    gitHeadGeometry: null,
    ghostMesh: null,
    flashUntil: isLiveUpdate ? performance.now() + 2600 : 0,
  };

  if (state.renderMode === 'edges') attachEdges(rec);
  state.parts.set(partMeta.id, rec);
  applyPartVisual(rec);
  applyExplodeForPart(rec);
  return rec;
}

function attachEdges(rec) {
  if (rec.edges || !rec.mesh.geometry) return;
  const pal = getPalette();
  const edgeGeo = new THREE.EdgesGeometry(rec.mesh.geometry, 28);
  const edgeMat = new THREE.LineBasicMaterial({
    color: pal.edgeColor,
    transparent: true,
    opacity: pal.edgeOpacity,
    clippingPlanes: getActiveClipPlanes(),
  });
  const lines = new THREE.LineSegments(edgeGeo, edgeMat);
  lines.raycast = () => {};
  rec.mesh.add(lines);
  rec.edges = lines;
}

function removePartRecord(partId) {
  const rec = state.parts.get(partId);
  if (!rec) return;
  rec.mesh.parent?.remove(rec.mesh);
  rec.mesh.geometry?.dispose();
  rec.material?.dispose();
  if (rec.edges) {
    rec.edges.geometry?.dispose();
    rec.edges.material?.dispose();
  }
  if (rec.prevGeometry) rec.prevGeometry.dispose();
  if (rec.gitHeadGeometry) rec.gitHeadGeometry.dispose();
  disposeGhostMesh(rec);
  state.parts.delete(partId);
  partHistory.remove(partId);
  state.selectedIds.delete(partId);
  state.liveModifiedIds.delete(partId);
  state.liveAddedIds.delete(partId);
  partStudio?.onPartsChanged();
}

function clearScene({ clearHistory = true } = {}) {
  posePanel?.stopAnimation();
  for (const id of Array.from(state.parts.keys())) removePartRecord(id);
  if (clearHistory) partHistory.clear();
  state.partOrder = [];
  state.groups = [];
  state.kinematics = null;
  state.pose = { ...HOME_POSE };
  robotPose = null;
  resetPoseGroups();
  refreshCords();
  explodeCtrl?.clearBlockerTints();
  explodeCtrl?.setFactor(0);
  explodeCtrl?.invalidateCache();
  printabilityCtrl?.clearOverlays();
  state.selectedIds.clear();
  state.hoveredId = null;
  state.lastClickPoint = null;
  state.lastClickPartId = null;
  state.liveModifiedIds.clear();
  state.liveAddedIds.clear();
  state.activityLog = [];
  clearMeasurements();
  clearDiffHeatmap({ silent: true });
  state.section.face.enabled = false;
  state.section.face.arming = false;
  state.section.face.point = null;
  state.section.face.normal = null;
  state.section.face.label = '';
  if (faceSectionGizmo) faceSectionGizmo.visible = false;
  document.getElementById('btn-section-face')?.classList.remove('active');
  clickPin.visible = false;
  updateSelectionBox();
  requestRender();
}

function isPartChanged(rec) {
  return (
    state.liveModifiedIds.has(rec.id) ||
    state.liveAddedIds.has(rec.id) ||
    (rec.meta.gitStatus && rec.meta.gitStatus !== 'clean')
  );
}

// Model-agnostic fastener detector (screws, bolts, nuts, washers, standoffs)
function isPartFastener(rec) {
  if (rec.meta.tags && Array.isArray(rec.meta.tags) && rec.meta.tags.includes('fastener')) return true;
  const n = (rec.meta.name || '').toLowerCase();
  if (/(bolt|screw|shcs|washer|fastener|rivet|stud|m3_\d|m4_\d|rotor\d)/i.test(n)) return true;
  if (/(^nut\d|nut\d|nut$|_nut)/i.test(n)) return true;
  if (!rec.meta.printable && rec.meta.materialCode === 'M' && /^(tie|clamp)\d+/i.test(n)) return true;
  return false;
}

function isPartEffectivelyVisible(rec) {
  if (!rec.visible) return false;
  if (!state.showFasteners && isPartFastener(rec)) return false;
  return true;
}

function applyPartVisual(rec) {
  const mat = rec.material;
  const pal = getPalette();
  const isSel = state.selectedIds.has(rec.id);
  const isHover = state.hoveredId === rec.id;
  const changed = isPartChanged(rec);
  const now = performance.now();
  const pulsing = rec.flashUntil > now;
  const effVis = isPartEffectivelyVisible(rec);

  rec.mesh.visible = effVis;
  if (rec.ghostMesh) {
    const hasValidGhost = Boolean(rec.prevGeometry || rec.gitHeadGeometry);
    rec.ghostMesh.visible = effVis && state.showBeforeGhost && hasValidGhost;
  }

  mat.color.copy(rec.baseColor);
  if (rec._heatmapActive) {
    mat.color.setHex(0xffffff);
  }
  mat.emissive.setHex(0x000000);
  mat.emissiveIntensity = 0;
  mat.wireframe = state.renderMode === 'wire';

  let opacity = 1.0;
  let transparent = false;

  if (state.renderMode === 'xray') {
    opacity = isSel ? 0.88 : 0.22;
    transparent = true;
  } else if (rec.ghosted) {
    opacity = 0.18;
    transparent = true;
  } else if (state.highlightChanged) {
    if (changed) {
      const isLive = state.liveModifiedIds.has(rec.id) || state.liveAddedIds.has(rec.id);
      mat.emissive.set(isLive ? pal.liveColor : pal.gitColor);
      mat.emissiveIntensity = 0.36;
      opacity = 1.0;
    } else if (!isSel) {
      opacity = 0.15;
      transparent = true;
    }
  }

  if (rec.tintColor) {
    mat.color.lerp(rec.tintColor, 0.58);
    mat.emissive.copy(rec.tintColor);
    mat.emissiveIntensity = 0.28;
  }

  if (isSel) {
    if (!rec.tintColor && !rec._heatmapActive) {
      mat.color.lerp(new THREE.Color(pal.selectColor), 0.42);
      mat.emissive.set(pal.selectEmissive);
    }
    mat.emissiveIntensity = rec._heatmapActive ? 0.16 : 0.40;
    if (opacity < 0.85 && !rec.ghosted) { opacity = 0.94; transparent = opacity < 1; }
  } else if (isHover) {
    mat.emissive.set(pal.hoverEmissive);
    mat.emissiveIntensity = 0.22;
  }

  if (pulsing) {
    const t = Math.max(0, (rec.flashUntil - now) / 2600);
    mat.emissive.set(pal.liveColor);
    mat.emissiveIntensity = 0.2 + 0.65 * t;
  }

  mat.opacity = opacity;
  mat.transparent = transparent;
  mat.depthWrite = !transparent || opacity > 0.7;
  mat.clippingPlanes = getActiveClipPlanes();

  if (rec.edges) {
    rec.edges.visible = state.renderMode === 'edges' && effVis;
    rec.edges.material.clippingPlanes = getActiveClipPlanes();
  }
}

function applyAllVisuals() {
  for (const rec of state.parts.values()) applyPartVisual(rec);
  updateSelectionBox();
  requestRender();
}

function updateSelectionBox() {
  controls.pivot = null;
  if (state.selectedIds.size === 0) {
    selectionBoxHelper.visible = false;
    return;
  }
  const box = new THREE.Box3();
  let any = false;
  for (const id of state.selectedIds) {
    const rec = state.parts.get(id);
    if (!rec || !isPartEffectivelyVisible(rec)) continue;
    rec.mesh.updateMatrixWorld(true);
    const b = rec.bbox.clone().applyMatrix4(rec.mesh.matrixWorld);
    box.union(b);
    any = true;
  }
  selectionBoxHelper.visible = any;
  if (any) {
    selectionBoxHelper.box.copy(box);
    controls.pivot = box.getCenter(new THREE.Vector3());
  }
}

let explodeCtrl = null;
let printabilityCtrl = null;
let partIdentityCtrl = null;
let partStudio = null;
let posePanel = null;
let commandPalette = null;
let measureCtrl = null;
let robotPanelCtrl = null;
let loadSeq = 0;

function applyExplodeForPart(rec) {
  if (explodeCtrl) {
    explodeCtrl.applyForPart(rec);
    return;
  }
  rec.mesh.position.set(0, 0, 0);
  if (rec.ghostMesh) rec.ghostMesh.position.set(0, 0, 0);
}

function applyExplodeAll() {
  if (explodeCtrl) {
    explodeCtrl.applyAll();
    return;
  }
  updateSelectionBox();
}

// ============================================================================
// Before / After Ghost Diff
// ============================================================================
async function refreshGhostForPart(rec) {
  if (!state.showBeforeGhost) {
    if (rec.ghostMesh) rec.ghostMesh.visible = false;
    return;
  }

  let ghostGeo = rec.prevGeometry || rec.gitHeadGeometry;
  if (!ghostGeo && rec.meta.canGitDiff && state.currentModelId) {
    const modelAtStart = state.currentModelId;
    try {
      const url = `/api/git-head-mesh?model=${encodeURIComponent(modelAtStart)}&file=${encodeURIComponent(rec.meta.file)}`;
      const loaded = await fetchGeometry(url, rec.meta.format);
      if (state.currentModelId !== modelAtStart || state.parts.get(rec.id) !== rec) {
        if (loaded?.multiMeshes) {
          for (const sub of loaded.multiMeshes) sub.geometry?.dispose();
        } else {
          loaded?.dispose?.();
        }
        return;
      }
      if (loaded && !loaded.multiMeshes) {
        rec.gitHeadGeometry = loaded;
        ghostGeo = rec.prevGeometry || loaded;
      }
    } catch {}
  }

  if (state.parts.get(rec.id) !== rec) return;

  if (!ghostGeo) {
    disposeGhostMesh(rec);
    return;
  }

  if (!rec.ghostMesh) {
    rec.ghostMesh = new THREE.Mesh(ghostGeo, createGhostMaterial());
    rec.ghostMesh.raycast = () => {};
    attachMeshToPoseGroup(rec.ghostMesh, rec.meta, true);
  } else if (rec.ghostMesh.geometry !== ghostGeo) {
    rec.ghostMesh.geometry = ghostGeo;
  }
  rec.ghostMesh.position.copy(rec.mesh.position);
  rec.ghostMesh.material.clippingPlanes = getActiveClipPlanes();
  rec.ghostMesh.visible = state.showBeforeGhost && isPartEffectivelyVisible(rec);
}

async function ensurePrevGeometryForPart(rec) {
  let prevGeo = rec.prevGeometry || rec.gitHeadGeometry;
  if (!prevGeo && rec.meta.canGitDiff && state.currentModelId) {
    const modelAtStart = state.currentModelId;
    try {
      const url = `/api/git-head-mesh?model=${encodeURIComponent(modelAtStart)}&file=${encodeURIComponent(rec.meta.file)}`;
      const loaded = await fetchGeometry(url, rec.meta.format);
      if (state.currentModelId !== modelAtStart || state.parts.get(rec.id) !== rec) {
        if (loaded?.multiMeshes) {
          for (const sub of loaded.multiMeshes) sub.geometry?.dispose();
        } else {
          loaded?.dispose?.();
        }
        return null;
      }
      if (loaded && !loaded.multiMeshes) {
        rec.gitHeadGeometry = loaded;
        prevGeo = rec.prevGeometry || loaded;
      }
    } catch {}
  }
  return prevGeo || null;
}

function clearDiffHeatmap({ silent = false } = {}) {
  let cleared = 0;
  for (const rec of state.parts.values()) {
    if (!rec._heatmapActive) continue;
    const geom = rec.mesh?.geometry;
    if (geom) {
      if (rec._origColorAttr) geom.setAttribute('color', rec._origColorAttr);
      else geom.deleteAttribute('color');
    }
    rec.material.vertexColors = Boolean(rec._origVertexColors);
    rec.material.needsUpdate = true;
    rec._heatmapActive = false;
    rec._origColorAttr = null;
    applyPartVisual(rec);
    cleared++;
  }
  if (!silent && cleared > 0) requestRender();
}

async function applyDiffHeatmap() {
  if (!state.showDiffHeatmap) {
    clearDiffHeatmap();
    return;
  }
  const candidates = [];
  for (const rec of state.parts.values()) {
    if (rec.prevGeometry || rec.gitHeadGeometry || rec.meta.canGitDiff) {
      candidates.push(rec);
    }
  }
  if (candidates.length === 0) {
    showToast('heatmap: no previous or Git HEAD geometry available for changed parts');
    return;
  }

  let applied = 0;
  let globalMin = Infinity;
  let globalMax = -Infinity;
  let totalSumSq = 0;
  let totalVerts = 0;

  await Promise.all(candidates.map(async (rec) => {
    const prevGeo = await ensurePrevGeometryForPart(rec);
    if (!state.showDiffHeatmap || state.parts.get(rec.id) !== rec || !prevGeo) return;
    const currGeo = rec.mesh?.geometry;
    const currPos = currGeo?.attributes?.position;
    if (!currPos || currPos.count === 0) return;

    const dev = computeMeshDeviationColors(currGeo, prevGeo);
    if (!rec._heatmapActive) {
      rec._origColorAttr = currGeo.getAttribute('color') || null;
      rec._origVertexColors = Boolean(rec.material.vertexColors);
    }
    currGeo.setAttribute('color', new THREE.BufferAttribute(dev.colors, 3));
    rec.material.vertexColors = true;
    rec.material.color.setHex(0xffffff);
    rec.material.needsUpdate = true;
    rec._heatmapActive = true;
    applyPartVisual(rec);

    if (dev.minMm < globalMin) globalMin = dev.minMm;
    if (dev.maxMm > globalMax) globalMax = dev.maxMm;
    totalSumSq += dev.rmsMm * dev.rmsMm * currPos.count;
    totalVerts += currPos.count;
    applied++;
  }));

  if (!state.showDiffHeatmap) {
    clearDiffHeatmap();
    return;
  }
  requestRender();
  if (applied > 0 && totalVerts > 0) {
    const rms = Math.sqrt(totalSumSq / totalVerts);
    showToast(
      `heatmap (${applied} part${applied === 1 ? '' : 's'}): min ${globalMin.toFixed(2)} / max ${globalMax.toFixed(2)} / RMS ${rms.toFixed(2)} mm`
    );
  } else {
    showToast('heatmap: no diff geometries found to compare');
  }
}

async function toggleDiffHeatmap() {
  state.showDiffHeatmap = !state.showDiffHeatmap;
  document.getElementById('btn-diff-heatmap')?.classList.toggle('active-diff', state.showDiffHeatmap);
  if (state.showDiffHeatmap) {
    await applyDiffHeatmap();
  } else {
    clearDiffHeatmap();
    applyAllVisuals();
    showToast('heatmap cleared');
  }
}

async function refreshAllGhosts() {
  const tasks = [];
  for (const rec of state.parts.values()) {
    if (state.showBeforeGhost && (rec.prevGeometry || rec.meta.canGitDiff)) {
      tasks.push(refreshGhostForPart(rec));
    } else if (rec.ghostMesh) {
      rec.ghostMesh.visible = false;
    }
  }
  await Promise.all(tasks);
}

// ============================================================================
// Model Loading & Discovery
// ============================================================================
const loadBar = document.getElementById('load-bar');
const loadBarFill = document.getElementById('load-bar-fill');
const loadBarLabel = document.getElementById('load-bar-label');
const emptyWorkspaceEl = document.getElementById('empty-workspace');

function setLoadProgress(done, total, label) {
  if (done >= total) {
    loadBar.classList.add('hidden');
    return;
  }
  loadBar.classList.remove('hidden');
  const pct = total > 0 ? Math.round((done / total) * 100) : 0;
  loadBarFill.style.width = `${pct}%`;
  loadBarLabel.textContent = label || `loading parts… ${done}/${total} (${pct}%)`;
}

let leaving = false;
/**
 * A server that was started again for another project answers on the same address, and its models can have
 * the same names. Then nothing of this page fits any more: a sketch that is open is kept with its own
 * project, and the page loads itself again and says so. Returns true when that happens.
 */
function leftProject(id) {
  if (leaving || !isOtherProject(id)) return leaving;
  leaving = true;
  disconnectSSE();
  let sketch = null;
  try {
    if (partStudio?.isSketching()) sketch = partStudio.finishSketch(true, { disk: false });
  } finally {
    history.replaceState({ otherProject: true, sketch }, '');
    location.reload();
  }
  return true;
}

onOtherProject(leftProject);

async function loadModelsList(selectAfter = null) {
  try {
    const resp = await fetch('/api/models', { cache: 'no-store' });
    const data = await resp.json();
    if (leftProject(data.project)) return;
    state.models = data.models || [];
    setProject(data.project);
  } catch {
    state.models = [];
  }

  const sel = document.getElementById('model-select');
  sel.innerHTML = '';

  if (state.models.length === 0) {
    hardwarePanel.setModel('', null);
    const opt = document.createElement('option');
    opt.value = '';
    opt.textContent = '(no models in workspace)';
    sel.appendChild(opt);
    emptyWorkspaceEl.classList.remove('hidden');
    livePill.className = 'live-pill';
    liveText.textContent = 'idle';
    rebuildGrid();
    return;
  }

  emptyWorkspaceEl.classList.add('hidden');
  for (const m of state.models) {
    const opt = document.createElement('option');
    opt.value = m.id;
    const tag = m.kind === 'step' ? ' [STEP]' : ` (${m.partCount})`;
    opt.textContent = `${m.label}${tag}`;
    sel.appendChild(opt);
  }

  const targetId = selectAfter || state.currentModelId || state.models[0].id;
  if (targetId && state.models.some(m => m.id === targetId)) {
    sel.value = targetId;
    if (targetId !== state.currentModelId) {
      await loadModel(targetId);
    }
  } else {
    sel.value = state.models[0].id;
    await loadModel(state.models[0].id);
  }
}

let partHistory = createPartHistory({ maxRevisions: 8 });
const modelLoadedListeners = new Set();
const partsChangedListeners = new Set();
const verifyChangedListeners = new Set();
const poseChangedListeners = new Set();
const kinematicsChangedListeners = new Set();
const insertionChangedListeners = new Set();
const printabilityChangedListeners = new Set();
const selectionChangedListeners = new Set();
const buildStatusListeners = new Set();
const emitModelLoaded = (payload) => { for (const cb of modelLoadedListeners) cb(payload); };
const emitPartsChanged = (payload) => { for (const cb of partsChangedListeners) cb(payload); };
const emitVerifyChanged = (payload) => { for (const cb of verifyChangedListeners) cb(payload); };
const emitPoseChanged = (payload) => { for (const cb of poseChangedListeners) cb(payload); };
const emitKinematicsChanged = (payload) => { for (const cb of kinematicsChangedListeners) cb(payload); };
const emitInsertionChanged = (payload) => { for (const cb of insertionChangedListeners) cb(payload); };
const emitPrintabilityChanged = (payload) => { for (const cb of printabilityChangedListeners) cb(payload); };
const emitSelectionChanged = () => { for (const cb of selectionChangedListeners) cb(); };
const emitBuildStatus = (payload) => { for (const cb of buildStatusListeners) cb(payload); };

const hardwarePanel = createBomPanel({
  download: triggerBlobDownload,
  locate(names) {
    const wanted = new Set(names);
    const matches = [...state.parts.values()].filter(rec => wanted.has(rec.meta.name));
    if (!matches.length) { showToast('Matching meshes are not loaded yet'); return; }
    for (const rec of matches) {
      rec.visible = true;
      rec.ghosted = false;
    }
    state.selectedIds = new Set(matches.map(rec => rec.id));
    state.lastClickPartId = matches[0].id;
    state.lastClickPoint = null;
    clickPin.visible = false;
    applyAllVisuals();
    renderPartsTree();
    renderInspector();
    focusPartIds([...state.selectedIds]);
    if (matches.length !== wanted.size) showToast('Some matching meshes are still loading');
  }
});

// Keep the picker and inspector on the same revision as the visible tree.
// STEP and 3MF can expand one source file into many scene objects.
function syncPartIndex() {
  state.partOrder = Array.from(state.parts.keys());
  const model = state.models.find(m => m.id === state.currentModelId);
  if (model?.kind !== 'dir' || state.currentModelMeta?.parts?.some(p => p.format === '3mf')) return;
  const count = state.parts.size;
  state.currentModelMeta.parts = [...state.parts.values()].map(rec => rec.meta);
  state.currentModelMeta.groups = state.groups;
  model.partCount = count;
  const picker = document.getElementById('model-select');
  const option = Array.from(picker.options).find(o => o.value === model.id);
  if (option) option.textContent = `${model.label} (${count})`;
}

async function loadModel(modelId) {
  const seq = ++loadSeq;
  disconnectSSE();
  clearScene({ clearHistory: false });
  partHistory = createPartHistory({ maxRevisions: 8, storageKey: projectKey('', modelId) });
  state.currentModelId = modelId;
  state.projectConfig = null;
  hardwarePanel.setModel(modelId, null);
  partIdentityCtrl?.setBom(modelId, null);
  printabilityCtrl?.setDfmReport(null);
  emptyWorkspaceEl.classList.add('hidden');

  setLoadProgress(0, 100, 'scanning cad model…');
  const resp = await fetch(`/api/model?id=${encodeURIComponent(modelId)}`, { cache: 'no-store' });
  if (seq !== loadSeq || modelId !== state.currentModelId) return;
  if (!resp.ok) {
    const err = await resp.json().catch(() => ({ error: 'Failed to load model' }));
    if (leftProject(err.project)) return;
    setLoadProgress(1, 1);
    emitModelLoaded({ modelId: null, meta: null, parts: [] });
    showToast(`error: ${err.error || resp.statusText}`);
    return;
  }
  const meta = await resp.json();
  if (leftProject(meta.project) || seq !== loadSeq || modelId !== state.currentModelId) return;
  state.currentModelMeta = meta;
  state.kinematics = meta.kinematics?.type === 'daedalus-r8' ? meta.kinematics : null;
  hardwarePanel.setModel(modelId, meta.bom);
  partIdentityCtrl?.setBom(modelId, meta.bom);
  state.groups = meta.groups || [];
  state.partOrder = meta.parts.map(p => p.id);

  if (meta.upAxis === 'Y' || meta.upAxis === 'Z') {
    setUpAxis(meta.upAxis, false);
  }

  const partsList = meta.parts;
  const total = partsList.length;
  let loaded = 0;
  const BATCH = 18;

  for (let i = 0; i < total; i += BATCH) {
    if (seq !== loadSeq || modelId !== state.currentModelId) return;
    const slice = partsList.slice(i, i + BATCH);
    await Promise.all(slice.map(async (p) => {
      try {
        const url = `/api/mesh?model=${encodeURIComponent(modelId)}&file=${encodeURIComponent(p.file)}&v=${p.hash}`;
        const res = await fetchGeometry(url, p.format);
        if (seq !== loadSeq || modelId !== state.currentModelId) {
          if (res?.multiMeshes) {
            for (const sub of res.multiMeshes) sub.geometry?.dispose();
          } else {
            res?.dispose?.();
          }
          return;
        }
        if (res && res.multiMeshes) {
          res.multiMeshes.forEach((sub, idx) => {
            if (!sub.geometry) return;
            addOrUpdatePartMesh({
              ...p,
              id: `${p.id}::${idx}`,
              name: sub.name || `${p.name}_${idx}`,
              group: p.name,
            }, sub.geometry, false);
          });
        } else if (res) {
          addOrUpdatePartMesh(p, res, false);
        }
      } catch (e) {
        console.warn('Failed to load mesh:', p.file, e);
      } finally {
        if (seq === loadSeq && modelId === state.currentModelId) {
          loaded++;
          setLoadProgress(loaded, total);
        }
      }
    }));
  }

  if (seq !== loadSeq || modelId !== state.currentModelId) return;
  syncPartIndex();

  applyPoseToScene();
  recomputeBounds(true);
  applyExplodeAll();
  rebuildGrid();
  fitCamera('iso', false);
  renderPartsTree();
  renderChangesPanel();
  updateChangedBadges();
  renderInspector();
  connectSSE(modelId);
  loadRoboticsData(modelId);
  emitPartsChanged({ modelId, initial: true, added: Array.from(state.parts.keys()), modified: [], removed: [] });
  emitModelLoaded({ modelId, meta, parts: Array.from(state.parts.values()) });
}

function updateRobotTabBadge(gatesArr = null, reqCount = 0) {
  const badge = document.getElementById('robot-badge');
  if (!badge) return;
  const list = Array.isArray(gatesArr) ? gatesArr : [];
  const fails = list.filter(g => g && (g.status === 'FAIL' || g.status === 'CARRIED_FAIL')).length;
  const warns = list.filter(g => g && g.status === 'WARN').length;
  if (fails > 0) {
    badge.textContent = String(fails);
    badge.className = 'tab-badge error';
    badge.title = `${fails} failing verification gate(s)`;
  } else if (warns > 0) {
    badge.textContent = String(warns);
    badge.className = 'tab-badge warn';
    badge.title = `${warns} warning gate(s)`;
  } else if (reqCount > 0) {
    badge.textContent = String(reqCount);
    badge.className = 'tab-badge accent';
    badge.title = `${reqCount} queued agent request(s)`;
  } else {
    badge.className = 'tab-badge hidden';
    badge.textContent = '';
  }
}

async function safeFetchJson(url, opts) {
  try {
    const resp = await fetch(url, opts || { cache: 'no-store' });
    if (!resp.ok) return null;
    return await resp.json();
  } catch {
    return null;
  }
}

/** Like fetch, but rejects with the server's own words and code. */
async function strictJson(url, opts) {
  let resp;
  try {
    resp = await projectFetch(url, opts || { cache: 'no-store' });
  } catch {
    throw new Error('The server did not answer. Is it still running?');
  }
  const data = await resp.json().catch(() => null);
  if (!resp.ok) throw Object.assign(new Error(data?.error || `The server answered with ${resp.status}`), { code: data?.code, reason: data?.reason });
  return data;
}
const strictPost = (url, body) => strictJson(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) });

async function persistRequestToServer({ text, parts = [], kind = 'note' }) {
  try {
    const resp = await projectFetch('/api/requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: String(text || '').trim(), parts, kind }),
    });
    if (resp.ok) robotPanelCtrl?.refreshQueue?.();
    else showToast('the request is only in this tab: the server did not save it');
  } catch {
    // Non-blocking: local queue already updated
  }
}

async function captureAndUploadViewport({ requestId = null, name = null, view = null } = {}) {
  try {
    if (view && ['iso', 'front', 'right', 'top', 'back', 'left', 'bottom'].includes(view)) {
      fitCamera(view, false);
    }
    renderer.render(scene, activeCamera);
    const pngBase64 = renderer.domElement.toDataURL('image/png');
    const payload = {
      requestId,
      model: state.currentModelId || null,
      name: name || null,
      pngBase64,
      camera: {
        position: activeCamera.position.toArray(),
        target: controls.target.toArray(),
        projection: state.projection,
      },
    };
    const resp = await projectFetch('/api/capture', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!resp.ok) return null;
    return await resp.json();
  } catch (err) {
    console.warn('Viewport capture failed:', err);
    return null;
  }
}

async function loadRoboticsData(modelId) {
  if (!modelId) return;
  const q = `?model=${encodeURIComponent(modelId)}`;
  const [cfg, rob, harn, ecad, gates, reqs, sketches, dfm] = await Promise.all([
    safeFetchJson(`/api/config${q}`),
    safeFetchJson(`/api/robot-kinematics${q}`),
    safeFetchJson(`/api/harness${q}`),
    safeFetchJson(`/api/ecad${q}`),
    safeFetchJson(`/api/gates${q}`),
    safeFetchJson(`/api/requests`),
    safeFetchJson(`/api/sketches`),
    safeFetchJson(`/api/dfm${q}`),
  ]);
  if (state.currentModelId !== modelId) return;

  if (cfg) state.projectConfig = cfg;
  if (dfm) printabilityCtrl?.setDfmReport(dfm);

  if (robotPanelCtrl) {
    robotPanelCtrl.setRobot(rob?.links && rob?.joints ? rob : null);
    robotPanelCtrl.setHarnessData(harn);
    robotPanelCtrl.setEcadData(ecad);
    robotPanelCtrl.setGatesData(gates);

    // Let robotPanelCtrl refresh requests & sketches from the server APIs
    if (reqs || sketches) robotPanelCtrl.refreshQueue();
  }
}

function recomputeBounds(resetSections = false) {
  const box = new THREE.Box3();
  let count = 0;
  for (const rec of state.parts.values()) {
    box.union(rec.bbox);
    count++;
  }
  if (count === 0) {
    box.set(new THREE.Vector3(-100, -100, -100), new THREE.Vector3(100, 100, 100));
  }
  state.bounds.copy(box);
  box.getCenter(state.center);
  const sphere = new THREE.Sphere();
  box.getBoundingSphere(sphere);
  state.radius = Math.max(sphere.radius, 10);

  const pad = Math.max(2, state.radius * 0.04);
  for (const axis of ['x', 'y', 'z']) {
    const s = state.section[axis];
    s.min = Math.floor(box.min[axis] - pad);
    s.max = Math.ceil(box.max[axis] + pad);
    if (resetSections) {
      s.enabled = false;
      s.flip = false;
      s.value = Math.round(state.center[axis] * 2) / 2;
    } else {
      s.value = Math.min(s.max, Math.max(s.min, s.value));
    }
  }
  syncSectionUI();
  updateClippingPlanes();
}

// ============================================================================
// Realtime SSE Watcher
// ============================================================================
const livePill = document.getElementById('live-pill');
const liveText = document.getElementById('live-text');

function disconnectSSE() {
  if (state.sse) {
    state.sse.close();
    state.sse = null;
  }
}

function connectSSE(modelId) {
  disconnectSSE();
  livePill.className = 'live-pill connecting';
  liveText.textContent = 'connecting';

  const es = new EventSource(`/api/events?model=${encodeURIComponent(modelId)}`);
  state.sse = es;

  function refreshBom(event) {
    if (es !== state.sse || state.currentModelId !== modelId) return;
    const data = JSON.parse(event.data);
    if (data.modelId === modelId) {
      hardwarePanel.setModel(modelId, data.bom);
      partIdentityCtrl?.setBom(modelId, data.bom);
    }
  }
  function applyKinematicsUpdate(nextKin) {
    const normalized = nextKin?.type === 'daedalus-r8' ? nextKin : null;
    const prevRev = state.kinematics?.revision ?? null;
    const nextRev = normalized?.revision ?? null;
    if (prevRev === nextRev && Boolean(state.kinematics) === Boolean(normalized)) return;
    state.kinematics = normalized;
    if (!normalized) {
      state.pose = { ...HOME_POSE };
    }
    applyPoseToScene();
    emitKinematicsChanged({ modelId, kinematics: state.kinematics });
  }
  es.addEventListener('bom_changed', refreshBom);
  es.addEventListener('kinematics_changed', (event) => {
    if (es !== state.sse || state.currentModelId !== modelId) return;
    try {
      const data = JSON.parse(event.data);
      if (data.modelId === modelId) applyKinematicsUpdate(data.kinematics);
    } catch {}
  });
  es.addEventListener('verify_changed', (event) => {
    if (es !== state.sse || state.currentModelId !== modelId) return;
    try {
      const data = JSON.parse(event.data);
      if (data.modelId === modelId) emitVerifyChanged(data);
    } catch {}
  });
  es.addEventListener('insertion_changed', (event) => {
    if (es !== state.sse || state.currentModelId !== modelId) return;
    try {
      const data = JSON.parse(event.data);
      if (data.modelId === modelId) emitInsertionChanged(data);
    } catch {}
  });
  es.addEventListener('printability_changed', (event) => {
    if (es !== state.sse || state.currentModelId !== modelId) return;
    try {
      const data = JSON.parse(event.data);
      if (data.modelId === modelId) emitPrintabilityChanged(data);
    } catch {}
  });
  es.addEventListener('build_status', (event) => {
    if (es !== state.sse) return;
    try {
      const data = JSON.parse(event.data);
      emitBuildStatus(data);
      if (data?.running === false) refreshDesign(); // it may have built what a merge left to build
    } catch {}
  });
  for (const evName of ['requests_changed', 'sketches_changed', 'captures_changed']) {
    es.addEventListener(evName, (event) => {
      if (es !== state.sse) return;
      let data = {};
      try { data = JSON.parse(event.data); } catch {}
      robotPanelCtrl?.handleSseEvent({ type: evName, ...data });
    });
  }
  es.addEventListener('design_changed', () => { if (es === state.sse) refreshDesign(); });
  es.addEventListener('robotics_changed', (event) => {
    if (es !== state.sse || state.currentModelId !== modelId) return;
    try {
      if (JSON.parse(event.data).modelId === modelId) loadRoboticsData(modelId);
    } catch {}
  });
  es.addEventListener('capture_requested', (event) => {
    if (es !== state.sse) return;
    let data = {};
    try { data = JSON.parse(event.data); } catch {}
    captureAndUploadViewport({
      requestId: data.requestId || null,
      name: data.name || null,
      view: data.view || null,
    });
  });
  // Preserve delivery order across long mesh downloads and reconnects.
  let changes = Promise.resolve();
  function enqueue(payload, snapshot = false) {
    changes = changes.then(() => {
      if (es !== state.sse || state.currentModelId !== modelId) return;
      if (snapshot) {
        if (!payload.parts || payload.parts.some(p => p.format === '3mf')) return;
        const diff = catchUp(state.parts, payload);
        if (!Object.values(diff).some(list => list.length)) return;
        Object.assign(payload, diff);
      }
      return applyChanges(payload);
    }).catch(error => console.warn('Live update failed:', error));
  }

  es.addEventListener('connected', (event) => {
    if (es !== state.sse || state.currentModelId !== modelId) return;
    if (leftProject(JSON.parse(event.data).project)) return;
    refreshBom(event);
    try {
      const data = JSON.parse(event.data);
      if (data.modelId === modelId && 'kinematics' in data) {
        applyKinematicsUpdate(data.kinematics);
        enqueue(data, true);
      }
    } catch {}
    livePill.className = 'live-pill connected';
    liveText.textContent = 'live';
  });

  es.addEventListener('parts_changed', async (ev) => {
    if (es !== state.sse || state.currentModelId !== modelId) return;
    let payload;
    try { payload = JSON.parse(ev.data); } catch { return; }
    if (payload.modelId && payload.modelId !== modelId) return;
    enqueue(payload);
  });

  async function applyChanges(payload) {
    livePill.classList.add('pulse');
    setTimeout(() => livePill.classList.remove('pulse'), 1000);

    const added = payload.added || [];
    const modified = payload.modified || [];
    const metaChanged = payload.metaChanged || [];
    const removed = payload.removed || [];

    for (const r of removed) removePartRecord(r.id);

    for (const m of metaChanged) {
      const rec = state.parts.get(m.id);
      if (rec) {
        const prevGroupIndex = rec.meta.groupIndex;
        rec.meta = { ...rec.meta, ...m };
        if (prevGroupIndex !== rec.meta.groupIndex) {
          attachMeshToPoseGroup(rec.mesh, rec.meta, false);
          if (rec.ghostMesh) attachMeshToPoseGroup(rec.ghostMesh, rec.meta, true);
        }
        rec.baseColor.set(m.color || '#8aa2b8');
        applyPartVisual(rec);
      }
    }

    const toFetch = [...added.map(p => ({ p, kind: 'added' })), ...modified.map(p => ({ p, kind: 'modified' }))];
    const updatedNames = [];
    const updatedIds = [];

    await Promise.all(toFetch.map(async ({ p, kind }) => {
      try {
        const url = `/api/mesh?model=${encodeURIComponent(modelId)}&file=${encodeURIComponent(p.file)}&v=${p.hash}`;
        const geom = await fetchGeometry(url, p.format);
        if (es !== state.sse || state.currentModelId !== modelId) {
          if (geom?.multiMeshes) {
            for (const sub of geom.multiMeshes) sub.geometry?.dispose();
          } else {
            geom?.dispose?.();
          }
          return;
        }
        if (geom && !geom.multiMeshes) {
          addOrUpdatePartMesh(p, geom, true);
          if (kind === 'added') state.liveAddedIds.add(p.id);
          else state.liveModifiedIds.add(p.id);
          updatedNames.push(p.name);
          updatedIds.push(p.id);
        }
      } catch (e) {
        console.warn('Live reload fetch failed:', p.file, e);
      }
    }));

    if (es !== state.sse || state.currentModelId !== modelId) return;

    if (payload.groups) state.groups = payload.groups;
    if ('kinematics' in payload) applyKinematicsUpdate(payload.kinematics);
    syncPartIndex();

    if (updatedIds.length > 0 || removed.length > 0) {
      state.lastUpdatedIds = updatedIds;
      recomputeBounds(false);
      applyExplodeAll();
      state.activityLog.unshift({
        time: new Date(payload.timestamp || Date.now()),
        added: added.map(p => ({ id: p.id, name: p.name })),
        modified: modified.map(p => ({ id: p.id, name: p.name, deltaBadge: partHistory.formatDeltaBadge(p.id) })),
        removed: removed.map(p => ({ id: p.id, name: p.name })),
      });
      if (state.activityLog.length > 40) state.activityLog.pop();

      const summaryParts = [];
      if (modified.length) summaryParts.push(`${modified.length} updated`);
      if (added.length) summaryParts.push(`${added.length} added`);
      if (removed.length) summaryParts.push(`${removed.length} removed`);
      const namesPreview = updatedNames.slice(0, 4).join(', ') + (updatedNames.length > 4 ? ` +${updatedNames.length - 4}` : '');
      showToast(
        `live update (${summaryParts.join(', ')}): ${namesPreview}`,
        updatedIds.length > 0 ? { label: 'focus updated', onClick: () => focusPartIds(updatedIds) } : null
      );
    }

    applyAllVisuals();
    if (state.showBeforeGhost) await refreshAllGhosts();
    if (state.showDiffHeatmap) await applyDiffHeatmap();
    if (es !== state.sse || state.currentModelId !== modelId) return;
    renderPartsTree();
    renderChangesPanel();
    updateChangedBadges();
    renderInspector();
    if (updatedIds.length > 0 || removed.length > 0 || metaChanged.length > 0) {
      emitPartsChanged({
        modelId,
        initial: false,
        added: added.map(p => p.id),
        modified: modified.map(p => p.id),
        removed: removed.map(p => p.id),
      });
    }
  }

  es.onerror = () => {
    if (es !== state.sse) return;
    livePill.className = 'live-pill error';
    liveText.textContent = 'reconnecting';
    // The server answers, but does not have this model: perhaps it shows another project now.
    if (es.readyState === EventSource.CLOSED) fetch('/api/models', { cache: 'no-store' }).then((r) => r.json()).then((data) => leftProject(data.project)).catch(() => {});
  };
}

// ============================================================================
// Camera, Smooth Transitions, Projection & Up-Axis
// ============================================================================
const prefersReducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

function animateCameraTo(toPos, toTarget, toOrthoHalfH = null, animate = true) {
  if (!animate || prefersReducedMotion()) {
    state.camAnim = null;
    controls.target.copy(toTarget);
    activeCamera.position.copy(toPos);
    if (state.projection === 'ortho' && toOrthoHalfH != null) {
      const aspect = viewportWrap.clientWidth / Math.max(1, viewportWrap.clientHeight);
      orthoCamera.left = -toOrthoHalfH * aspect;
      orthoCamera.right = toOrthoHalfH * aspect;
      orthoCamera.top = toOrthoHalfH;
      orthoCamera.bottom = -toOrthoHalfH;
      orthoCamera.zoom = 1;
      orthoCamera.updateProjectionMatrix();
    }
    controls.updateView();
    requestRender();
    return;
  }

  state.camAnim = {
    start: performance.now(),
    duration: 260,
    fromPos: activeCamera.position.clone(),
    toPos: toPos.clone(),
    fromTarget: controls.target.clone(),
    toTarget: toTarget.clone(),
    fromHalfH: (orthoCamera.top - orthoCamera.bottom) / (2 * orthoCamera.zoom),
    toHalfH: toOrthoHalfH,
  };
  requestRender();
}

function setUpAxis(axis, refit = true) {
  state.upAxis = axis;
  const up = axis === 'Z' ? new THREE.Vector3(0, 0, 1) : new THREE.Vector3(0, 1, 0);
  perspCamera.up.copy(up);
  orthoCamera.up.copy(up);
  document.getElementById('btn-up-axis').textContent = `${axis.toLowerCase()}-up`;
  rebuildGrid();
  if (refit) fitCamera('iso', true);
}

function setProjection(mode) {
  if (state.projection === mode) return;
  state.camAnim = null;
  const prevCam = activeCamera;
  const pos = prevCam.position.clone();
  const target = controls.target.clone();
  const dist = pos.distanceTo(target);

  state.projection = mode;
  const btn = document.getElementById('btn-proj');
  btn.textContent = mode === 'ortho' ? 'ortho' : 'persp';
  btn.classList.toggle('active', mode === 'ortho');

  if (mode === 'ortho') {
    const aspect = viewportWrap.clientWidth / Math.max(1, viewportWrap.clientHeight);
    const halfH = Math.tan(THREE.MathUtils.degToRad(perspCamera.fov * 0.5)) * dist;
    orthoCamera.left = -halfH * aspect;
    orthoCamera.right = halfH * aspect;
    orthoCamera.top = halfH;
    orthoCamera.bottom = -halfH;
    orthoCamera.zoom = 1;
    orthoCamera.position.copy(pos);
    orthoCamera.lookAt(target);
    orthoCamera.updateProjectionMatrix();
    activeCamera = orthoCamera;
  } else {
    const halfH = (orthoCamera.top - orthoCamera.bottom) / (2 * orthoCamera.zoom);
    const newDist = halfH / Math.tan(THREE.MathUtils.degToRad(perspCamera.fov * 0.5));
    const dir = pos.sub(target).normalize();
    perspCamera.position.copy(target).addScaledVector(dir, Math.max(newDist, 5));
    perspCamera.lookAt(target);
    perspCamera.updateProjectionMatrix();
    activeCamera = perspCamera;
  }

  controls.object = activeCamera;
  controls.target.copy(target);
  controls.updateView();
  requestRender();
}

function directionForPreset(preset) {
  if (state.upAxis === 'Z') {
    if (preset === 'front') return new THREE.Vector3(0, -1, 0);
    if (preset === 'back') return new THREE.Vector3(0, 1, 0);
    if (preset === 'right') return new THREE.Vector3(1, 0, 0);
    if (preset === 'left') return new THREE.Vector3(-1, 0, 0);
    if (preset === 'top') return new THREE.Vector3(0, -0.001, 1);
    if (preset === 'bottom') return new THREE.Vector3(0, 0.001, -1);
    return new THREE.Vector3(1.15, -1.25, 0.72);
  }
  if (preset === 'front') return new THREE.Vector3(0, 0, 1);
  if (preset === 'back') return new THREE.Vector3(0, 0, -1);
  if (preset === 'right') return new THREE.Vector3(1, 0, 0);
  if (preset === 'left') return new THREE.Vector3(-1, 0, 0);
  if (preset === 'top') return new THREE.Vector3(0, 1, 0.001);
  if (preset === 'bottom') return new THREE.Vector3(0, -1, 0.001);
  return new THREE.Vector3(1.15, 0.72, 1.25);
}

function fitBox(box, preset = 'iso', animate = true) {
  const center = box.getCenter(new THREE.Vector3());
  const sphere = new THREE.Sphere();
  box.getBoundingSphere(sphere);
  const r = Math.max(sphere.radius, 8);
  const dir = directionForPreset(preset).normalize();
  const fovRad = THREE.MathUtils.degToRad(perspCamera.fov);
  const dist = (r / Math.sin(fovRad / 2)) * 1.12;

  perspCamera.near = Math.max(0.2, r * 0.002);
  perspCamera.far = Math.max(12000, r * 40);
  perspCamera.updateProjectionMatrix();

  const toPos = center.clone().addScaledVector(dir, dist);
  animateCameraTo(toPos, center, r * 1.2, animate);
}

function fitCamera(preset = 'iso', animate = true) {
  // In Part view, presets frame the single part instead of the assembly.
  const bounds = partStudio?.isPartView() ? (partStudio.partBox() || state.bounds) : state.bounds;
  if (preset === 'fit') {
    const dir = activeCamera.position.clone().sub(controls.target).normalize();
    const sphere = new THREE.Sphere();
    bounds.getBoundingSphere(sphere);
    const r = Math.max(sphere.radius, 8);
    const dist = (r / Math.sin(THREE.MathUtils.degToRad(perspCamera.fov) / 2)) * 1.12;
    const center = bounds.getCenter(new THREE.Vector3());
    const toPos = center.clone().addScaledVector(dir, dist);
    animateCameraTo(toPos, center, r * 1.2, animate);
    return;
  }
  fitBox(bounds, preset, animate);
}

function focusPartIds(ids) {
  const box = new THREE.Box3();
  let any = false;
  for (const id of ids) {
    const rec = state.parts.get(id);
    if (!rec) continue;
    rec.mesh.updateMatrixWorld(true);
    const b = rec.bbox.clone().applyMatrix4(rec.mesh.matrixWorld);
    box.union(b);
    any = true;
  }
  if (!any) return;
  const dir = activeCamera.position.clone().sub(controls.target).normalize();
  const center = box.getCenter(new THREE.Vector3());
  const sphere = new THREE.Sphere();
  box.getBoundingSphere(sphere);
  const r = Math.max(sphere.radius, 6);
  const dist = (r / Math.sin(THREE.MathUtils.degToRad(perspCamera.fov) / 2)) * 1.38;
  const toPos = center.clone().addScaledVector(dir, dist);
  animateCameraTo(toPos, center, r * 1.45, true);
}

// ============================================================================
// Viewport PNG Snapshot
// ============================================================================
function downloadSnapshot() {
  renderer.render(scene, activeCamera);
  const w = canvas.width;
  const h = canvas.height;
  const out = document.createElement('canvas');
  out.width = w;
  out.height = h;
  const ctx = out.getContext('2d');
  const pal = getPalette();

  // Paint matching archival / obsidian backdrop
  const grad = ctx.createRadialGradient(w * 0.5, h * 0.35, 0, w * 0.5, h * 0.5, Math.max(w, h) * 0.72);
  grad.addColorStop(0, pal.bgGradTop);
  grad.addColorStop(1, pal.bgGradBot);
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(canvas, 0, 0);

  const slug = (state.currentModelMeta?.label || 'cad-ide').replace(/[^A-Za-z0-9_-]+/g, '_');
  const link = document.createElement('a');
  link.download = `${slug}_snapshot.png`;
  link.href = out.toDataURL('image/png');
  link.click();
  showToast(`saved ${link.download}`);
}

// ============================================================================
// Section Viewer
// ============================================================================
function updateClippingPlanes() {
  const bSize = state.bounds.getSize(new THREE.Vector3());
  const span = Math.max(bSize.x, bSize.y, bSize.z, 50) * 1.15;
  const activeLabels = [];

  for (const axis of ['x', 'y', 'z']) {
    const cfg = state.section[axis];
    const plane = clipPlanes[axis];
    const sign = cfg.flip ? 1 : -1;
    const normal = new THREE.Vector3(
      axis === 'x' ? sign : 0,
      axis === 'y' ? sign : 0,
      axis === 'z' ? sign : 0
    );
    plane.set(normal, -sign * cfg.value);

    const gizmo = sectionGizmos[axis];
    gizmo.visible = cfg.enabled && state.section.showHelpers;
    gizmo.scale.set(span, span, 1);
    gizmo.position.copy(state.center);
    gizmo.position[axis] = cfg.value;

    if (cfg.enabled) {
      activeLabels.push(`${axis.toUpperCase()} ${cfg.flip ? '≥' : '≤'} ${cfg.value.toFixed(1)}mm`);
    }
  }

  sharedUniforms.uTintInterior.value = state.section.tintInterior ? 1.0 : 0.0;

  if (state.section.face.enabled && state.section.face.point && state.section.face.normal) {
    faceSectionGizmo.visible = state.section.showHelpers;
    faceSectionGizmo.scale.set(span, span, 1);
    faceSectionGizmo.position.copy(state.section.face.point);
    faceSectionGizmo.quaternion.setFromUnitVectors(
      new THREE.Vector3(0, 0, 1),
      state.section.face.normal.clone().normalize()
    );
    activeLabels.push(state.section.face.label || 'face plane');
  } else {
    faceSectionGizmo.visible = false;
  }

  const active = getActiveClipPlanes();
  cords.clip(active);
  wiring.clip(active);
  for (const rec of state.parts.values()) {
    rec.material.clippingPlanes = active;
    if (rec.edges) rec.edges.material.clippingPlanes = active;
    if (rec.ghostMesh) rec.ghostMesh.material.clippingPlanes = active;
  }
  printabilityCtrl?.syncClippingPlanes(active);
  requestRender();

  const secHud = document.getElementById('section-hud');
  const dotSec = document.getElementById('dot-section');
  const btnSec = document.getElementById('btn-tool-section');
  if (activeLabels.length > 0) {
    secHud.classList.remove('hidden');
    document.getElementById('section-hud-text').textContent = `section: ${activeLabels.join(' · ')}`;
    dotSec.className = 'dot-ind on';
    btnSec.classList.add('active');
  } else {
    secHud.classList.add('hidden');
    dotSec.className = 'dot-ind';
    btnSec.classList.remove('active');
  }
}

function getActiveSectionSummary() {
  const parts = [];
  for (const axis of ['x', 'y', 'z']) {
    const cfg = state.section[axis];
    if (cfg.enabled) parts.push(`${axis.toUpperCase()} ${cfg.flip ? '>=' : '<='} ${cfg.value.toFixed(1)} mm`);
  }
  if (state.section.face.enabled) {
    parts.push(state.section.face.label || 'face-aligned plane');
  }
  return parts.join(', ');
}

function syncSectionUI() {
  for (const axis of ['x', 'y', 'z']) {
    const cfg = state.section[axis];
    document.getElementById(`sec-${axis}-on`).checked = cfg.enabled;
    const slider = document.getElementById(`sec-${axis}-slider`);
    slider.min = cfg.min;
    slider.max = cfg.max;
    slider.value = cfg.value;
    document.getElementById(`sec-${axis}-num`).value = Number(cfg.value.toFixed(1));
    document.getElementById(`sec-${axis}-flip`).textContent = cfg.flip ? '≥ keep' : '≤ keep';
    document.querySelector(`.axis-card[data-axis="${axis}"]`).classList.toggle('enabled', cfg.enabled);
  }
  document.getElementById('chk-section-helpers').checked = state.section.showHelpers;
  document.getElementById('chk-section-interior').checked = state.section.tintInterior;
}

// ============================================================================
// Clipping-Aware Raycasting & Selection
// ============================================================================
const raycaster = new THREE.Raycaster();
const pointerNDC = new THREE.Vector2();

function pickAtClient(clientX, clientY) {
  const rect = canvas.getBoundingClientRect();
  pointerNDC.x = ((clientX - rect.left) / rect.width) * 2 - 1;
  pointerNDC.y = -((clientY - rect.top) / rect.height) * 2 + 1;
  raycaster.setFromCamera(pointerNDC, activeCamera);

  const visibleMeshes = [];
  for (const rec of state.parts.values()) {
    if (isPartEffectivelyVisible(rec)) visibleMeshes.push(rec.mesh);
  }
  const hits = raycaster.intersectObjects(visibleMeshes, false);
  const activePlanes = getActiveClipPlanes();

  for (const hit of hits) {
    let clipped = false;
    for (const pl of activePlanes) {
      if (pl.distanceToPoint(hit.point) < -0.02) { clipped = true; break; }
    }
    if (!clipped) {
      return {
        partId: hit.object.userData.partId,
        point: hit.point.clone(),
        distance: hit.distance,
        faceNormal: hit.face ? hit.face.normal.clone() : null,
        faceIndex: hit.faceIndex ?? null,
      };
    }
  }
  return null;
}

let downPos = null;
canvas.addEventListener('pointerdown', (e) => {
  if (e.button === 0) downPos = { x: e.clientX, y: e.clientY };
});

canvas.addEventListener('pointermove', (e) => {
  if (e.buttons !== 0) {
    document.getElementById('hover-pill').classList.add('hidden');
    partIdentityCtrl?.clearHoverTooltip();
    return;
  }
  if (state.measureMode && measureCtrl?.isActive()) {
    const snap = measureCtrl.handlePointerMove(e.clientX, e.clientY);
    renderMeasureHud(snap);
  }
  const hit = pickAtClient(e.clientX, e.clientY);
  const nextHover = hit ? hit.partId : null;
  if (nextHover !== state.hoveredId) {
    const prev = state.hoveredId ? state.parts.get(state.hoveredId) : null;
    state.hoveredId = nextHover;
    if (prev) applyPartVisual(prev);
    const curr = nextHover ? state.parts.get(nextHover) : null;
    if (curr) applyPartVisual(curr);
    requestRender();
  }
  updateHoverPill(nextHover);
  partIdentityCtrl?.onHoverChanged(nextHover ? state.parts.get(nextHover) : null);
});

canvas.addEventListener('pointerleave', () => {
  if (state.hoveredId) {
    const prev = state.parts.get(state.hoveredId);
    state.hoveredId = null;
    if (prev) applyPartVisual(prev);
  }
  updateHoverPill(null);
  partIdentityCtrl?.clearHoverTooltip();
});

canvas.addEventListener('pointerup', (e) => {
  if (e.button !== 0 || !downPos) return;
  const dist = Math.hypot(e.clientX - downPos.x, e.clientY - downPos.y);
  downPos = null;
  if (dist > 5) return;

  const hit = pickAtClient(e.clientX, e.clientY);
  if (state.section.face.arming) {
    if (hit && hit.faceNormal) {
      const rec = state.parts.get(hit.partId);
      const worldNormal = hit.faceNormal.clone();
      if (rec?.mesh) worldNormal.transformDirection(rec.mesh.matrixWorld);
      worldNormal.normalize();
      faceClipPlane.setFromNormalAndCoplanarPoint(worldNormal.clone().negate(), hit.point);
      state.section.face.enabled = true;
      state.section.face.arming = false;
      state.section.face.point = hit.point.clone();
      state.section.face.normal = worldNormal;
      state.section.face.label = `face (${rec?.meta?.name || 'mesh'})`;
      document.getElementById('btn-section-face')?.classList.remove('active');
      canvas.style.cursor = 'default';
      updateClippingPlanes();
      showToast(`face-aligned section on ${rec?.meta?.name || 'mesh'}`);
    } else {
      showToast('click a planar mesh face to slice');
    }
    return;
  }
  if (state.measureMode) {
    if (measureCtrl?.isActive()) {
      const added = measureCtrl.handlePointerClick(e.clientX, e.clientY);
      renderMeasureHud(null, added);
      if (hit && !added && measureCtrl.getMode() === 'diameter') showToast('no hole or arc here: click its edge');
    } else if (hit) {
      addMeasurePoint(hit.point, state.parts.get(hit.partId)?.meta.name || 'Point');
    }
    return;
  }
  if (printabilityCtrl?.isWallProbeMode()) {
    printabilityCtrl.handleCanvasClick(hit);
    return;
  }

  if (!hit) {
    if (!e.shiftKey) {
      state.selectedIds.clear();
      state.lastClickPoint = null;
      state.lastClickPartId = null;
      clickPin.visible = false;
      applyAllVisuals();
      renderPartsTree();
      renderInspector();
    }
    return;
  }

  selectPart(hit.partId, { additive: e.shiftKey, point: hit.point });
});

canvas.addEventListener('dblclick', (e) => {
  if (state.measureMode || printabilityCtrl?.isWallProbeMode()) return;
  const hit = pickAtClient(e.clientX, e.clientY);
  if (hit) {
    selectPart(hit.partId, { additive: false, point: hit.point });
    focusPartIds([hit.partId]);
  }
});

function selectPart(partId, { additive = false, point = null, scrollTree = true } = {}) {
  if (!state.parts.has(partId)) return;
  if (additive) {
    if (state.selectedIds.has(partId)) state.selectedIds.delete(partId);
    else state.selectedIds.add(partId);
  } else {
    state.selectedIds.clear();
    state.selectedIds.add(partId);
  }

  state.lastClickPartId = partId;
  state.lastClickPoint = point;
  if (point) {
    clickPin.position.copy(point);
    clickPin.scale.setScalar(Math.max(0.6, state.radius * 0.0045));
    clickPin.visible = true;
  } else {
    clickPin.visible = false;
  }

  const rec = state.parts.get(partId);
  if (rec && scrollTree) state.collapsedGroups.delete(rec.meta.group);

  applyAllVisuals();
  renderPartsTree();
  renderInspector();

  if (scrollTree) {
    const row = document.querySelector(`.part-row[data-part-id="${CSS.escape(partId)}"]`);
    if (row) row.scrollIntoView({ block: 'nearest' });
  }
}

function updateHoverPill(partId) {
  const pill = document.getElementById('hover-pill');
  if (!partId || !state.parts.has(partId)) {
    pill.classList.add('hidden');
    return;
  }
  const rec = state.parts.get(partId);
  pill.classList.remove('hidden');
  document.getElementById('hover-swatch').style.background = rec.meta.color || '#8aa2b8';
  document.getElementById('hover-name').textContent = rec.meta.name;
  document.getElementById('hover-group').textContent = rec.meta.group;

  const badge = document.getElementById('hover-badge');
  if (state.liveModifiedIds.has(partId) || state.liveAddedIds.has(partId)) {
    badge.textContent = 'LIVE';
    badge.className = 'hover-badge badge-live';
  } else if (rec.meta.gitStatus && rec.meta.gitStatus !== 'clean') {
    badge.textContent = rec.meta.gitStatus.toUpperCase();
    badge.className = 'hover-badge badge-git';
  } else {
    badge.className = 'hover-badge hidden';
  }
}

// ============================================================================
// Measurement Tool
// ============================================================================
function renderMeasureHud(hoverSnap = null, justAdded = null) {
  const mode = measureCtrl?.getMode() || state.measureModeName || 'distance';
  document.querySelectorAll('#measure-hud [data-measure-mode]').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.measureMode === mode);
  });

  const snapBadge = document.getElementById('measure-snap-badge');
  if (snapBadge) {
    if (hoverSnap && hoverSnap.kind) {
      const extra = hoverSnap.kind === 'hole-center' && hoverSnap.diameterMm
        ? ` Ø${Number(hoverSnap.diameterMm).toFixed(2)}`
        : '';
      snapBadge.textContent = `${hoverSnap.kind}${extra}`;
      snapBadge.className = `measure-snap-badge snap-${hoverSnap.kind}`;
    } else {
      snapBadge.className = 'measure-snap-badge hidden';
      snapBadge.textContent = '';
    }
  }

  const readout = document.getElementById('measure-readout');
  const pinnedListEl = document.getElementById('measure-pinned-list');
  const sendBtn = document.getElementById('btn-measure-send');
  const copyBtn = document.getElementById('btn-measure-copy');

  const items = measureCtrl ? measureCtrl.getMeasurements() : [];
  const latest = justAdded || (items.length ? items[items.length - 1] : null);

  if (latest) {
    const txt = formatMeasurementSummary(latest);
    state.lastMeasureText = txt;
    state.lastMeasureParts = Array.isArray(latest.partNames) ? latest.partNames : [];
    readout.textContent = txt;
    copyBtn?.classList.remove('hidden');
    sendBtn?.classList.remove('hidden');
  } else if (state.measurePoints.length === 0) {
    const hint = mode === 'diameter'
      ? 'Hover & click a hole/arc edge to measure Ø'
      : mode === 'angle'
      ? 'Click 3 points (vertex second) for angle…'
      : mode === 'gap'
      ? 'Click 2 parallel planar faces for gap…'
      : 'Click first point on any part…';
    readout.textContent = hint;
    if (items.length === 0) {
      copyBtn?.classList.add('hidden');
      sendBtn?.classList.add('hidden');
    }
  }

  if (pinnedListEl) {
    pinnedListEl.innerHTML = '';
    pinnedListEl.classList.toggle('hidden', items.length === 0);
    for (const m of items) {
      const row = document.createElement('div');
      row.className = 'measure-pinned-item';
      const label = document.createElement('span');
      label.className = 'measure-pinned-text';
      label.textContent = formatMeasurementSummary(m);
      const sendOne = document.createElement('button');
      sendOne.type = 'button';
      sendOne.className = 'mini-btn';
      sendOne.textContent = 'req';
      sendOne.title = 'Send measurement to agent request queue';
      sendOne.addEventListener('click', () => {
        const txt = formatMeasurementSummary(m);
        sendMeasureTextToRequest(txt, m.partNames || []);
      });
      const delOne = document.createElement('button');
      delOne.type = 'button';
      delOne.className = 'mini-btn';
      delOne.textContent = '×';
      delOne.title = 'Remove measurement';
      delOne.addEventListener('click', () => {
        measureCtrl?.removeMeasurement(m.id);
        renderMeasureHud();
      });
      row.append(label, sendOne, delOne);
      pinnedListEl.appendChild(row);
    }
  }
}

function sendMeasureTextToRequest(text, partNames = []) {
  const summary = String(text || '').trim();
  if (!summary) return;
  const uniqueParts = [...new Set(partNames.filter(Boolean))];
  state.requests.push({
    uid: crypto.randomUUID ? crypto.randomUUID() : String(Date.now() + Math.random()),
    partId: null,
    partName: uniqueParts.length ? uniqueParts.join(' ↔ ') : 'Measurement',
    group: 'Measure',
    file: state.currentModelMeta?.label || '',
    source: null,
    bboxText: '',
    centerText: '',
    point: null,
    sectionText: getActiveSectionSummary(),
    note: summary,
  });
  renderRequestsPanel();
  persistRequestToServer({ text: summary, parts: uniqueParts, kind: 'measurement' });
  showToast('measurement sent to request queue');
}

function setMeasureMode(on) {
  if (on && printabilityCtrl?.isWallProbeMode()) {
    printabilityCtrl.setWallProbeMode(false, { silent: true });
  }
  if (on && state.section.face.arming) {
    state.section.face.arming = false;
    document.getElementById('btn-section-face')?.classList.remove('active');
  }
  state.measureMode = on;
  document.getElementById('btn-tool-measure').classList.toggle('active', on);
  document.getElementById('measure-hud').classList.toggle('hidden', !on);
  canvas.style.cursor = on ? 'crosshair' : (printabilityCtrl?.isWallProbeMode() ? 'crosshair' : 'default');
  if (on) {
    measureCtrl?.setMode(state.measureModeName || 'distance');
    renderMeasureHud();
  } else {
    measureCtrl?.disable();
    clearMeasurements();
  }
  requestRender();
}

function clearMeasurements() {
  state.measurePoints = [];
  state.lastMeasureText = '';
  state.lastMeasureParts = [];
  while (measureRoot.children.length > 0) {
    const c = measureRoot.children.pop();
    c.geometry?.dispose();
    c.material?.dispose();
  }
  measureCtrl?.clearMeasurements();
  const readout = document.getElementById('measure-readout');
  if (readout) readout.textContent = 'Click first point on any part…';
  document.getElementById('btn-measure-copy')?.classList.add('hidden');
  document.getElementById('btn-measure-send')?.classList.add('hidden');
  const pinnedListEl = document.getElementById('measure-pinned-list');
  if (pinnedListEl) { pinnedListEl.innerHTML = ''; pinnedListEl.classList.add('hidden'); }
  requestRender();
}

function addMeasurePoint(pt, partName) {
  if (state.measurePoints.length >= 2) clearMeasurements();
  state.measurePoints.push({ point: pt.clone(), partName });

  const col = getPalette().measureColor;
  const pinSize = Math.max(0.8, state.radius * 0.005);
  const sphere = new THREE.Mesh(
    new THREE.SphereGeometry(pinSize, 16, 16),
    new THREE.MeshBasicMaterial({ color: col, depthTest: false })
  );
  sphere.position.copy(pt);
  sphere.renderOrder = 1000;
  measureRoot.add(sphere);

  const readout = document.getElementById('measure-readout');
  if (state.measurePoints.length === 1) {
    readout.textContent = `P1 (${partName}): [${pt.x.toFixed(2)}, ${pt.y.toFixed(2)}, ${pt.z.toFixed(2)}] — click P2…`;
  } else {
    const [p1, p2] = state.measurePoints;
    const lineGeo = new THREE.BufferGeometry().setFromPoints([p1.point, p2.point]);
    const lineMat = new THREE.LineBasicMaterial({ color: col, depthTest: false });
    const line = new THREE.Line(lineGeo, lineMat);
    line.renderOrder = 999;
    measureRoot.add(line);

    const dist = p1.point.distanceTo(p2.point);
    const dx = Math.abs(p2.point.x - p1.point.x);
    const dy = Math.abs(p2.point.y - p1.point.y);
    const dz = Math.abs(p2.point.z - p1.point.z);
    readout.textContent = `Dist: ${dist.toFixed(2)} mm  (ΔX ${dx.toFixed(2)}, ΔY ${dy.toFixed(2)}, ΔZ ${dz.toFixed(2)})`;
    document.getElementById('btn-measure-copy').classList.remove('hidden');
  }
}

// ============================================================================
// Left Panel: Parts Tree & Activity Feed
// ============================================================================
function renderPartsTree() {
  const container = document.getElementById('parts-tree');
  const q = state.searchQuery.trim().toLowerCase();

  const filtered = [];
  for (const id of state.partOrder) {
    const rec = state.parts.get(id);
    if (!rec) continue;
    if (state.filterMode === 'changed' && !isPartChanged(rec)) continue;
    if (state.filterMode === 'printable' && !rec.meta.printable) continue;
    if (state.filterMode === 'fasteners' && !isPartFastener(rec)) continue;
    if (state.filterMode === 'selected' && !state.selectedIds.has(id)) continue;
    if (q) {
      const hay = `${rec.meta.name} ${rec.meta.group} ${rec.meta.file} ${rec.meta.source || ''}`.toLowerCase();
      if (!hay.includes(q)) continue;
    }
    filtered.push(rec);
  }

  document.getElementById('tab-parts-count').textContent = state.parts.size;

  const frag = document.createDocumentFragment();
  if (filtered.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-small';
    empty.textContent = 'No matching parts.';
    frag.appendChild(empty);
    container.innerHTML = '';
    container.appendChild(frag);
    return;
  }

  const makePartRow = (rec) => {
    const row = document.createElement('div');
    row.className = 'part-row';
    if (state.selectedIds.has(rec.id)) row.classList.add('selected');
    if (!isPartEffectivelyVisible(rec)) row.classList.add('hidden-part');
    if (rec.flashUntil > performance.now()) row.classList.add('live-flash');
    row.dataset.partId = rec.id;

    const sw = document.createElement('span');
    sw.className = 'part-swatch';
    sw.style.background = rec.meta.color || '#8aa2b8';

    const nameEl = document.createElement('span');
    nameEl.className = 'part-row-name';
    nameEl.textContent = rec.meta.name;
    nameEl.title = `${rec.meta.name} (${rec.meta.group})`;

    row.append(sw, nameEl);

    if (state.liveModifiedIds.has(rec.id) || state.liveAddedIds.has(rec.id)) {
      const b = document.createElement('span');
      b.className = 'badge badge-live';
      b.textContent = state.liveAddedIds.has(rec.id) ? 'NEW' : 'LIVE';
      row.appendChild(b);
    } else if (rec.meta.gitStatus && rec.meta.gitStatus !== 'clean') {
      const b = document.createElement('span');
      b.className = 'badge badge-git';
      b.textContent = 'MOD';
      row.appendChild(b);
    } else if (rec.meta.printable) {
      const b = document.createElement('span');
      b.className = 'badge badge-print';
      b.textContent = 'STL';
      row.appendChild(b);
    }

    const eye = document.createElement('button');
    eye.className = `eye-btn ${rec.visible ? '' : 'off'}`;
    eye.textContent = rec.visible ? '◉' : '○';
    eye.title = rec.visible ? 'Hide part' : 'Show part';
    eye.addEventListener('click', (e) => {
      e.stopPropagation();
      rec.visible = !rec.visible;
      applyPartVisual(rec);
      updateSelectionBox();
      renderPartsTree();
    });
    row.appendChild(eye);

    row.addEventListener('click', (e) => {
      selectPart(rec.id, { additive: e.shiftKey, scrollTree: false });
    });
    row.addEventListener('dblclick', () => {
      selectPart(rec.id, { additive: false, scrollTree: false });
      focusPartIds([rec.id]);
    });
    return row;
  };

  if (state.flatList) {
    for (const rec of filtered) frag.appendChild(makePartRow(rec));
  } else {
    const byGroup = new Map();
    for (const rec of filtered) {
      const g = rec.meta.group || 'Parts';
      if (!byGroup.has(g)) byGroup.set(g, []);
      byGroup.get(g).push(rec);
    }
    for (const [gName, items] of byGroup) {
      const block = document.createElement('div');
      block.className = 'group-block';
      const collapsed = state.collapsedGroups.has(gName) && !q;
      const allVisible = items.some(r => r.visible);

      const gRow = document.createElement('div');
      gRow.className = 'group-row';
      gRow.innerHTML = `<span class="group-caret">${collapsed ? '▸' : '▾'}</span><span class="group-name"></span><span class="group-count">${items.length}</span>`;
      gRow.querySelector('.group-name').textContent = gName;

      const gEye = document.createElement('button');
      gEye.className = `eye-btn ${allVisible ? '' : 'off'}`;
      gEye.textContent = allVisible ? '◉' : '○';
      gEye.title = allVisible ? `Hide group ${gName}` : `Show group ${gName}`;
      gEye.addEventListener('click', (e) => {
        e.stopPropagation();
        const nextVis = !allVisible;
        for (const r of items) {
          r.visible = nextVis;
          applyPartVisual(r);
        }
        updateSelectionBox();
        renderPartsTree();
      });
      gRow.appendChild(gEye);

      gRow.addEventListener('click', () => {
        if (state.collapsedGroups.has(gName)) state.collapsedGroups.delete(gName);
        else state.collapsedGroups.add(gName);
        renderPartsTree();
      });

      block.appendChild(gRow);
      if (!collapsed) {
        const ch = document.createElement('div');
        ch.className = 'group-children';
        for (const rec of items) ch.appendChild(makePartRow(rec));
        block.appendChild(ch);
      }
      frag.appendChild(block);
    }
  }

  container.innerHTML = '';
  container.appendChild(frag);
}

function updateChangedBadges() {
  let count = 0;
  let fastCount = 0;
  for (const rec of state.parts.values()) {
    if (isPartChanged(rec)) count++;
    if (isPartFastener(rec)) fastCount++;
  }
  const fastBadge = document.getElementById('fasteners-count-badge');
  if (fastBadge) {
    fastBadge.textContent = fastCount;
    fastBadge.classList.toggle('hidden', fastCount === 0);
  }
  const badge = document.getElementById('changed-count-badge');
  const tabBadge = document.getElementById('tab-changes-count');
  const dot = document.getElementById('dot-changed');
  if (count > 0) {
    badge.textContent = count;
    badge.classList.remove('hidden');
    tabBadge.textContent = count;
    tabBadge.classList.remove('hidden');
    dot.className = 'dot-ind on-warn';
  } else {
    badge.classList.add('hidden');
    tabBadge.classList.add('hidden');
    dot.className = 'dot-ind';
  }
}

function renderChangesPanel() {
  const gitList = document.getElementById('git-changes-list');
  const liveList = document.getElementById('live-changes-list');

  const gitParts = Array.from(state.parts.values()).filter(r => r.meta.gitStatus && r.meta.gitStatus !== 'clean');
  gitList.innerHTML = '';
  if (gitParts.length === 0) {
    gitList.innerHTML = '<div class="empty-small">No uncommitted CAD changes in Git.</div>';
  } else {
    for (const rec of gitParts) {
      const item = document.createElement('div');
      item.className = 'change-item';
      item.innerHTML = `
        <span class="part-swatch" style="background:${rec.meta.color}"></span>
        <div class="change-item-main">
          <div class="change-item-name"></div>
          <div class="change-item-meta"></div>
        </div>
        <span class="badge badge-git">${rec.meta.gitStatus.toUpperCase()}</span>
      `;
      item.querySelector('.change-item-name').textContent = rec.meta.name;
      item.querySelector('.change-item-meta').textContent = rec.meta.group + (rec.meta.source ? ` · ${rec.meta.source}` : '');
      const gitDelta = partHistory.formatDeltaBadge(rec.id);
      if (gitDelta) {
        const db = document.createElement('div');
        db.className = 'delta-badge';
        db.textContent = gitDelta;
        item.querySelector('.change-item-main').appendChild(db);
      }
      item.addEventListener('click', () => {
        selectPart(rec.id, { additive: false });
        focusPartIds([rec.id]);
      });
      gitList.appendChild(item);
    }
  }

  liveList.innerHTML = '';
  if (state.activityLog.length === 0) {
    liveList.innerHTML = '<div class="empty-small">Watching model folder in realtime… CAD rebuilds stream here automatically.</div>';
  } else {
    for (const entry of state.activityLog) {
      const all = [
        ...entry.modified.map(p => ({ ...p, tag: 'MOD' })),
        ...entry.added.map(p => ({ ...p, tag: 'NEW' })),
        ...entry.removed.map(p => ({ ...p, tag: 'DEL' })),
      ];
      const ts = entry.time.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
      for (const p of all) {
        const item = document.createElement('div');
        item.className = 'change-item';
        item.innerHTML = `
          <div class="change-item-main">
            <div class="change-item-name"></div>
            <div class="change-item-meta">${ts}</div>
          </div>
          <span class="badge badge-live">${p.tag}</span>
        `;
        item.querySelector('.change-item-name').textContent = p.name;
        const liveDelta = p.deltaBadge || (p.tag === 'MOD' ? partHistory.formatDeltaBadge(p.id) : '');
        if (liveDelta) {
          const db = document.createElement('div');
          db.className = 'delta-badge';
          db.textContent = liveDelta;
          item.querySelector('.change-item-main').appendChild(db);
        }
        if (p.tag !== 'DEL') {
          item.addEventListener('click', () => {
            selectPart(p.id, { additive: false });
            focusPartIds([p.id]);
          });
        }
        liveList.appendChild(item);
      }
    }
  }
}

// ============================================================================
// Right Panel: Inspector & Change Requests
// ============================================================================
function formatPartRef(rec, includePoint = false) {
  const bits = [`group: ${rec.meta.group}`, `file: ${state.currentModelMeta?.label || ''}/${rec.meta.file}`];
  if (rec.meta.source) bits.push(`src: ${rec.meta.source}`);
  bits.push(`size: ${rec.size.x.toFixed(1)}×${rec.size.y.toFixed(1)}×${rec.size.z.toFixed(1)} mm`);
  bits.push(`center: [${rec.center.x.toFixed(1)}, ${rec.center.y.toFixed(1)}, ${rec.center.z.toFixed(1)}]`);
  if (includePoint && state.lastClickPoint && state.lastClickPartId === rec.id) {
    const p = state.lastClickPoint;
    bits.push(`point: [${p.x.toFixed(1)}, ${p.y.toFixed(1)}, ${p.z.toFixed(1)}]`);
  }
  return `\`${rec.meta.name}\` (${bits.join(', ')})`;
}

function renderInspector() {
  emitSelectionChanged();
  const emptyEl = document.getElementById('inspect-empty');
  const contentEl = document.getElementById('inspect-content');

  const selHud = document.getElementById('selection-hud');
  if (state.selectedIds.size === 0) {
    emptyEl.classList.remove('hidden');
    contentEl.classList.add('hidden');
    if (selHud) selHud.classList.add('hidden');
    partIdentityCtrl?.renderIdentityCard([], null);
    partIdentityCtrl?.updateSelectionHud([], null);
    explodeCtrl?.renderAssemblyCard(null);
    printabilityCtrl?.renderPrintCard(null);
    return;
  }

  emptyEl.classList.add('hidden');
  contentEl.classList.remove('hidden');

  const ids = Array.from(state.selectedIds);
  const selectedRecs = ids.map(id => state.parts.get(id)).filter(Boolean);
  const primary = state.parts.get(ids[ids.length - 1]);
  if (!primary) {
    partIdentityCtrl?.renderIdentityCard([], null);
    partIdentityCtrl?.updateSelectionHud([], null);
    explodeCtrl?.renderAssemblyCard(null);
    printabilityCtrl?.renderPrintCard(null);
    return;
  }

  if (selHud) {
    selHud.classList.remove('hidden');
    document.getElementById('sel-hud-swatch').style.background = primary.meta.color || '#8aa2b8';
    document.getElementById('sel-hud-name').textContent = ids.length > 1
      ? `${primary.meta.name} +${ids.length - 1}`
      : primary.meta.name;
    const hudStlBtn = document.getElementById('btn-hud-export-stl');
    if (hudStlBtn) {
      const label = ids.length > 1 ? `export ${ids.length} .stl` : 'export .stl';
      hudStlBtn.lastChild.textContent = ' ' + label;
    }
    const hudStepBtn = document.getElementById('btn-hud-export-step');
    if (hudStepBtn) {
      const hasStep = Boolean(
        state.currentModelMeta?.format === 'step' ||
        state.currentModelMeta?.kind === 'step' ||
        primary.meta?.format === 'step' ||
        /\.step$|\.stp$/i.test(primary.meta?.source || primary.meta?.file || '')
      );
      hudStepBtn.classList.toggle('hidden', !hasStep);
    }
  }
  partIdentityCtrl?.updateSelectionHud(selectedRecs, primary);

  document.getElementById('insp-swatch').style.background = primary.meta.color || '#8aa2b8';
  document.getElementById('insp-name').textContent = primary.meta.name;

  const subBits = [primary.meta.group];
  if (primary.meta.printable) subBits.push('Printable STL');
  if (isPartFastener(primary)) subBits.push('Fastener');
  if (state.liveModifiedIds.has(primary.id)) subBits.push('Updated Live');
  else if (primary.meta.gitStatus && primary.meta.gitStatus !== 'clean') subBits.push(`Git ${primary.meta.gitStatus}`);
  document.getElementById('insp-sub').textContent = subBits.join(' · ');

  partIdentityCtrl?.renderIdentityCard(selectedRecs, primary);
  renderDeltaCard(document.getElementById('insp-delta-card'), partHistory, primary.id, {
    densityGCm3: primary.meta.densityGCm3,
    material: primary.meta.material,
  });
  explodeCtrl?.renderAssemblyCard(primary);
  printabilityCtrl?.renderPrintCard(primary);

  const metaEl = document.getElementById('insp-meta');
  const rows = [
    ['Group', primary.meta.group],
    ['Size', `${primary.size.x.toFixed(2)} × ${primary.size.y.toFixed(2)} × ${primary.size.z.toFixed(2)} mm`],
    ['Center', `X ${primary.center.x.toFixed(1)}, Y ${primary.center.y.toFixed(1)}, Z ${primary.center.z.toFixed(1)} mm`],
    ['Bounds Z', `${primary.bbox.min.z.toFixed(1)} .. ${primary.bbox.max.z.toFixed(1)} mm`],
  ];
  if (state.lastClickPoint && state.lastClickPartId === primary.id) {
    const p = state.lastClickPoint;
    rows.push(['Clicked', `X ${p.x.toFixed(2)}, Y ${p.y.toFixed(2)}, Z ${p.z.toFixed(2)} mm`]);
  }
  if (primary.meta.source) rows.push(['Source', primary.meta.source]);
  rows.push(['File', primary.meta.file]);
  if (primary.meta.triCount != null) rows.push(['Triangles', primary.meta.triCount.toLocaleString()]);
  rows.push(['Updated', new Date(primary.meta.mtimeMs).toLocaleTimeString()]);

  metaEl.innerHTML = '';
  for (const [k, v] of rows) {
    const kEl = document.createElement('div');
    kEl.className = 'meta-k';
    kEl.textContent = k;
    const vEl = document.createElement('div');
    vEl.className = 'meta-v';
    vEl.textContent = v;
    metaEl.append(kEl, vEl);
  }

  const multiWrap = document.getElementById('multi-select-list');
  if (ids.length > 1) {
    multiWrap.classList.remove('hidden');
    document.getElementById('multi-count').textContent = ids.length;
    const list = document.getElementById('multi-items');
    list.innerHTML = '';
    for (const id of ids) {
      const r = state.parts.get(id);
      if (!r) continue;
      const chip = document.createElement('span');
      chip.className = 'chip';
      chip.style.margin = '2px';
      chip.style.display = 'inline-block';
      chip.textContent = r.meta.name;
      list.appendChild(chip);
    }
  } else {
    multiWrap.classList.add('hidden');
  }

  const canDiff = Boolean(primary.prevGeometry || primary.meta.canGitDiff);
  const diffBtn = document.getElementById('btn-insp-diff');
  diffBtn.disabled = !canDiff;
  diffBtn.style.opacity = canDiff ? '1' : '0.45';
}

function addRequestForSelected() {
  if (state.selectedIds.size === 0) return;
  const input = document.getElementById('quick-note-input');
  const note = input.value.trim();
  const includePt = document.getElementById('chk-include-point').checked;
  const sectionText = includePt ? getActiveSectionSummary() : '';

  for (const id of state.selectedIds) {
    const rec = state.parts.get(id);
    if (!rec) continue;
    const pt = (includePt && state.lastClickPoint && state.lastClickPartId === id)
      ? `[${state.lastClickPoint.x.toFixed(1)}, ${state.lastClickPoint.y.toFixed(1)}, ${state.lastClickPoint.z.toFixed(1)}] mm`
      : null;

    state.requests.push({
      uid: crypto.randomUUID ? crypto.randomUUID() : String(Date.now() + Math.random()),
      partId: rec.id,
      partName: rec.meta.name,
      group: rec.meta.group,
      file: `${state.currentModelMeta?.label || ''}/${rec.meta.file}`,
      source: rec.meta.source || null,
      bboxText: `${rec.size.x.toFixed(1)}×${rec.size.y.toFixed(1)}×${rec.size.z.toFixed(1)} mm`,
      centerText: `[${rec.center.x.toFixed(1)}, ${rec.center.y.toFixed(1)}, ${rec.center.z.toFixed(1)}] mm`,
      point: pt,
      sectionText,
      note: note || '(inspect / modify this part)',
    });
  }

  input.value = '';
  renderRequestsPanel();
  const reqNames = Array.from(state.selectedIds).map(id => state.parts.get(id)?.meta.name).filter(Boolean);
  persistRequestToServer({
    text: [
      note || `(inspect / modify ${reqNames.join(', ') || 'part'})`,
      state.requests.at(-1)?.point && `Point: ${state.requests.at(-1).point}`,
      sectionText && `Section: ${sectionText}`,
    ].filter(Boolean).join('\n'),
    parts: reqNames,
  });
  showToast(`added to requests (${state.requests.length} total)`);
}

function buildPromptText() {
  if (state.requests.length === 0) {
    return 'Select parts and add notes in the Inspect tab to build a copyable change request.';
  }
  const modelLabel = state.currentModelMeta?.label || 'current model';
  const lines = [`CAD Change Request (model: \`${modelLabel}\`):`];
  for (const r of state.requests) {
    if (r.kind === 'sketch') {
      lines.push(`- ${r.promptText}`);
      continue;
    }
    const meta = [`group: \`${r.group}\``];
    if (r.source) meta.push(`src: \`${r.source}\``);
    meta.push(`size: ${r.bboxText}`);
    if (r.point) meta.push(`point: ${r.point}`);
    if (r.sectionText) meta.push(`section: ${r.sectionText}`);
    lines.push(`- **\`${r.partName}\`** (${meta.join(', ')}): ${r.note}`);
  }
  return lines.join('\n');
}

function renderRequestsPanel() {
  const badge = document.getElementById('tab-req-count');
  badge.textContent = state.requests.length;
  badge.classList.toggle('hidden', state.requests.length === 0);

  const list = document.getElementById('requests-list');
  list.innerHTML = '';
  if (state.requests.length === 0) {
    list.innerHTML = '<div class="empty-small">No queued requests yet. Click a part in the 3D view and add a note.</div>';
  } else {
    for (const r of state.requests) {
      const card = document.createElement('div');
      card.className = 'req-card';
      card.innerHTML = `
        <div class="req-card-head">
          <span class="req-part-link"></span>
          <button class="chrome-icon-btn small" title="Remove">×</button>
        </div>
        <div class="req-note"></div>
        <div class="req-meta"></div>
      `;
      const link = card.querySelector('.req-part-link');
      link.textContent = r.partName;
      link.addEventListener('click', () => {
        if (state.parts.has(r.partId)) {
          selectPart(r.partId, { additive: false });
          focusPartIds([r.partId]);
        }
      });
      card.querySelector('.req-note').textContent = r.note;
      card.querySelector('.req-meta').textContent = r.kind === 'sketch'
        ? [`✏ sketch "${r.sketchName}"`, r.files?.json].filter(Boolean).join(' · ')
        : [r.group, r.source, r.point, r.sectionText].filter(Boolean).join(' · ');
      card.querySelector('button').addEventListener('click', () => {
        state.requests = state.requests.filter(x => x.uid !== r.uid);
        renderRequestsPanel();
      });
      list.appendChild(card);
    }
  }
  document.getElementById('prompt-preview').textContent = buildPromptText();
}

// ============================================================================
// Toast & Clipboard
// ============================================================================
let toastTimer = null;
function showToast(msg, action = null) {
  const el = document.getElementById('toast');
  const msgEl = document.getElementById('toast-msg');
  const btn = document.getElementById('toast-action');
  msgEl.textContent = msg;
  if (action) {
    btn.textContent = action.label;
    btn.classList.remove('hidden');
    btn.onclick = () => { action.onClick(); el.classList.add('hidden'); };
  } else {
    btn.classList.add('hidden');
    btn.onclick = null;
  }
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), action ? 6500 : 2800);
}

async function copyText(text, label = 'copied to clipboard') {
  try {
    await navigator.clipboard.writeText(text);
    showToast(label);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
    showToast(label);
  }
}

// ============================================================================
// UI Event Wiring
// ============================================================================
function switchLeftTab(tab) {
  document.querySelectorAll('[data-left-tab]').forEach(b => b.classList.toggle('active', b.dataset.leftTab === tab));
  for (const pane of document.querySelectorAll('#left-panel > .panel-body')) {
    pane.classList.toggle('active', pane.id === 'left-tab-' + tab);
  }
  document.getElementById('left-panel').classList.toggle('is-wide', tab === 'design');
  document.getElementById('left-panel').classList.remove('collapsed');
  if (tab === 'design') refreshDesign();
  resizeViewport();
}
document.querySelectorAll('[data-left-tab]').forEach(btn => {
  btn.addEventListener('click', () => switchLeftTab(btn.dataset.leftTab));
});

function switchRightTab(tab) {
  const target = (tab === 'pose' && state.kinematics?.type !== 'daedalus-r8') ? 'inspect' : tab;
  document.querySelectorAll('[data-right-tab]').forEach(b => b.classList.toggle('active', b.dataset.rightTab === target));
  for (const pane of document.querySelectorAll('#right-panel > .panel-body')) {
    pane.classList.toggle('active', pane.id === `right-tab-${target}`);
  }
  document.getElementById('right-panel').classList.toggle('is-wide', target === 'flat');
  document.getElementById('right-panel').classList.remove('collapsed');
  if (target === 'flat') refreshFlat();
  resizeViewport();
}
document.querySelectorAll('[data-right-tab]').forEach(btn => {
  btn.addEventListener('click', () => switchRightTab(btn.dataset.rightTab));
});

// Design review, flat pattern and part window: made on first use, and read again only while they are shown.
let designPanel = null;
function refreshDesign() {
  const pane = document.getElementById('left-tab-design');
  if (!pane.classList.contains('active')) return;
  if (designPanel) designPanel.refresh();
  else designPanel = mountDesignPanel(pane, { fetchJson: strictJson, postJson: strictPost, onSelectParts: showPartsByName });
}

let flatView = null;
function refreshFlat() {
  const pane = document.getElementById('right-tab-flat');
  if (!pane.classList.contains('active')) return;
  const target = { modelId: state.currentModelId, partId: viewerApi.getPrimarySelectedPart()?.id ?? null };
  if (flatView) flatView.update(target);
  else flatView = mountFlatView(pane, { fetchJson: strictJson, postJson: strictPost, ...target });
}

/** Select and frame parts; say so when the open model does not have them. */
function showPartsByName(names) {
  const found = names.filter((name) => viewerApi.getPartByName(name));
  if (found.length) viewerApi.locatePartsByName(found);
  const lost = names.filter((name) => !found.includes(name));
  if (lost.length) showToast(`not in this model: ${lost.join(', ')}`);
}

const partMaker = mountPartMaker(document.getElementById('part-maker-root'), {
  fetchJson: strictJson,
  postJson: strictPost,
  async onShow(name) {
    await loadModelsList('parts/out');
    showPartsByName([name]);
    switchRightTab('flat');
  },
});
document.getElementById('btn-part-maker').addEventListener('click', () => partMaker.open());
document.getElementById('btn-welcome-part').addEventListener('click', () => partMaker.open());
window.addEventListener('focus', () => refreshDesign()); // cards may have been edited in another program

function toggleLeftPanel() {
  document.getElementById('left-panel').classList.toggle('collapsed');
  resizeViewport();
}
function toggleRightPanel() {
  document.getElementById('right-panel').classList.toggle('collapsed');
  resizeViewport();
}
document.getElementById('btn-toggle-left').addEventListener('click', toggleLeftPanel);
document.getElementById('btn-toggle-right').addEventListener('click', toggleRightPanel);

document.getElementById('model-select').addEventListener('change', (e) => {
  if (e.target.value) loadModel(e.target.value);
});
document.getElementById('btn-refresh-models').addEventListener('click', () => loadModelsList(state.currentModelId));
document.getElementById('btn-welcome-rescan').addEventListener('click', () => loadModelsList());

// Theme & Snapshot & Help
document.getElementById('btn-theme-toggle').addEventListener('click', toggleTheme);
document.getElementById('btn-screenshot').addEventListener('click', downloadSnapshot);

const helpModal = document.getElementById('help-modal');
function closeHelpModal() { helpModal.classList.add('hidden'); }
document.getElementById('btn-help').addEventListener('click', () => helpModal.classList.toggle('hidden'));
document.getElementById('btn-close-help').addEventListener('click', closeHelpModal);
document.getElementById('btn-done-help').addEventListener('click', closeHelpModal);
helpModal.addEventListener('click', (e) => { if (e.target === helpModal) closeHelpModal(); });

// Open custom path modal
const openModal = document.getElementById('open-modal');
const customPathInput = document.getElementById('custom-path-input');
const openModalErr = document.getElementById('open-modal-error');
function openPathDialog() {
  openModal.classList.remove('hidden');
  customPathInput.focus();
  customPathInput.select();
}
function closeOpenModal() { openModal.classList.add('hidden'); openModalErr.classList.add('hidden'); }
document.getElementById('btn-open-path').addEventListener('click', openPathDialog);
document.getElementById('btn-welcome-open').addEventListener('click', openPathDialog);
document.getElementById('btn-close-modal').addEventListener('click', closeOpenModal);
document.getElementById('btn-cancel-modal').addEventListener('click', closeOpenModal);
openModal.addEventListener('click', (e) => { if (e.target === openModal) closeOpenModal(); });

async function confirmOpenPath() {
  const p = customPathInput.value.trim();
  if (!p) return;
  openModalErr.classList.add('hidden');
  const btn = document.getElementById('btn-confirm-open');
  btn.textContent = 'opening…';
  btn.disabled = true;
  try {
    const resp = await projectFetch('/api/models/open', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: p }),
    });
    const data = await resp.json();
    if (!resp.ok) throw new Error(data.error || 'Could not open path');
    closeOpenModal();
    await loadModelsList(data.model.id);
    showToast(`opened ${data.model.label} (${data.partCount} parts)`);
  } catch (err) {
    openModalErr.textContent = err.message;
    openModalErr.classList.remove('hidden');
  } finally {
    btn.textContent = 'open & watch';
    btn.disabled = false;
  }
}
document.getElementById('btn-confirm-open').addEventListener('click', confirmOpenPath);
customPathInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') confirmOpenPath(); });

// Camera & view controls
document.querySelectorAll('[data-cam]').forEach(btn => {
  btn.addEventListener('click', () => fitCamera(btn.dataset.cam, true));
});
document.getElementById('btn-proj').addEventListener('click', () => {
  setProjection(state.projection === 'persp' ? 'ortho' : 'persp');
});
document.getElementById('btn-up-axis').addEventListener('click', () => {
  setUpAxis(state.upAxis === 'Z' ? 'Y' : 'Z', true);
});
function setRenderMode(mode) {
  state.renderMode = mode;
  document.querySelectorAll('#render-mode-group .seg-btn').forEach(b => b.classList.toggle('active', b.dataset.mode === mode));
  if (state.renderMode === 'edges') {
    for (const rec of state.parts.values()) attachEdges(rec);
  }
  applyAllVisuals();
}
document.querySelectorAll('#render-mode-group .seg-btn').forEach(btn => {
  btn.addEventListener('click', () => setRenderMode(btn.dataset.mode));
});

// Toolbar tools
function openSectionTool() {
  switchRightTab('section');
  if (!state.section.x.enabled && !state.section.y.enabled && !state.section.z.enabled) {
    state.section.x.enabled = true;
    state.section.x.value = Math.round(state.center.x * 2) / 2;
    syncSectionUI();
    updateClippingPlanes();
  }
}
document.getElementById('btn-tool-section').addEventListener('click', openSectionTool);
document.getElementById('btn-tool-measure').addEventListener('click', () => setMeasureMode(!state.measureMode));
document.getElementById('btn-measure-clear').addEventListener('click', clearMeasurements);
document.getElementById('btn-measure-exit').addEventListener('click', () => setMeasureMode(false));
document.getElementById('btn-measure-copy').addEventListener('click', () => {
  copyText(document.getElementById('measure-readout').textContent, 'measurement copied');
});
document.getElementById('btn-measure-send')?.addEventListener('click', () => {
  const txt = state.lastMeasureText || document.getElementById('measure-readout')?.textContent || '';
  if (txt) sendMeasureTextToRequest(txt, state.lastMeasureParts || []);
});
document.querySelectorAll('#measure-hud [data-measure-mode]').forEach(btn => {
  btn.addEventListener('click', () => {
    const mode = btn.dataset.measureMode;
    state.measureModeName = mode;
    if (!state.measureMode) setMeasureMode(true);
    else {
      measureCtrl?.setMode(mode);
      renderMeasureHud();
    }
  });
});

function toggleFasteners() {
  state.showFasteners = !state.showFasteners;
  const btn = document.getElementById('btn-toggle-fasteners');
  btn.setAttribute('aria-pressed', String(state.showFasteners));
  applyAllVisuals();
  renderPartsTree();
  showToast(state.showFasteners ? 'screws & nuts visible' : 'screws & nuts hidden');
}
document.getElementById('btn-toggle-fasteners').addEventListener('click', toggleFasteners);

function toggleHighlightChanged() {
  state.highlightChanged = !state.highlightChanged;
  document.getElementById('btn-highlight-changed').classList.toggle('active-warn', state.highlightChanged);
  applyAllVisuals();
}
document.getElementById('btn-highlight-changed').addEventListener('click', toggleHighlightChanged);

async function toggleBeforeGhost() {
  state.showBeforeGhost = !state.showBeforeGhost;
  document.getElementById('btn-before-ghost').classList.toggle('active-diff', state.showBeforeGhost);
  await refreshAllGhosts();
  applyAllVisuals();
  if (state.showBeforeGhost) showToast('showing before (previous / git head) ghost');
}
document.getElementById('btn-before-ghost').addEventListener('click', toggleBeforeGhost);
document.getElementById('btn-diff-heatmap')?.addEventListener('click', toggleDiffHeatmap);

// Search & filters
const searchInput = document.getElementById('part-search');
const clearSearchBtn = document.getElementById('btn-clear-search');
searchInput.addEventListener('input', () => {
  state.searchQuery = searchInput.value;
  clearSearchBtn.classList.toggle('hidden', !state.searchQuery);
  renderPartsTree();
});
clearSearchBtn.addEventListener('click', () => {
  searchInput.value = '';
  state.searchQuery = '';
  clearSearchBtn.classList.add('hidden');
  renderPartsTree();
});
document.querySelectorAll('[data-filter]').forEach(btn => {
  btn.addEventListener('click', () => {
    state.filterMode = btn.dataset.filter;
    document.querySelectorAll('[data-filter]').forEach(b => b.classList.toggle('active', b === btn));
    renderPartsTree();
  });
});
document.getElementById('btn-flat-toggle').addEventListener('click', (e) => {
  state.flatList = !state.flatList;
  e.target.textContent = state.flatList ? 'flat' : 'grouped';
  e.target.classList.toggle('active', state.flatList);
  renderPartsTree();
});

// Visibility & Explode
function showAllParts() {
  for (const rec of state.parts.values()) { rec.visible = true; rec.ghosted = false; }
  applyAllVisuals();
  renderPartsTree();
}
function isolateSelected() {
  if (state.selectedIds.size === 0) return;
  for (const rec of state.parts.values()) rec.visible = state.selectedIds.has(rec.id);
  applyAllVisuals();
  renderPartsTree();
}
function hideSelected() {
  if (state.selectedIds.size === 0) return;
  for (const id of state.selectedIds) {
    const rec = state.parts.get(id);
    if (rec) rec.visible = false;
  }
  applyAllVisuals();
  renderPartsTree();
}
function ghostSelected() {
  if (state.selectedIds.size === 0) return;
  for (const id of state.selectedIds) {
    const rec = state.parts.get(id);
    if (rec) rec.ghosted = !rec.ghosted;
  }
  applyAllVisuals();
}

document.getElementById('btn-show-all').addEventListener('click', showAllParts);
document.getElementById('btn-hide-others').addEventListener('click', isolateSelected);

function markBaseline() {
  state.liveModifiedIds.clear();
  state.liveAddedIds.clear();
  state.activityLog = [];
  for (const rec of state.parts.values()) {
    if (rec.prevGeometry) {
      const oldPrev = rec.prevGeometry;
      if (rec.ghostMesh && rec.ghostMesh.geometry === oldPrev) {
        if (rec.gitHeadGeometry) {
          rec.ghostMesh.geometry = rec.gitHeadGeometry;
        } else {
          disposeGhostMesh(rec);
        }
      }
      oldPrev.dispose();
      rec.prevGeometry = null;
    }
  }
  partHistory.resetBaseline();
  if (state.showBeforeGhost) refreshAllGhosts();
  applyAllVisuals();
  renderPartsTree();
  renderChangesPanel();
  updateChangedBadges();
  renderInspector();
  showToast('session diff baseline reset');
}
function focusChangedParts() {
  const ids = Array.from(state.parts.values()).filter(isPartChanged).map(r => r.id);
  if (ids.length === 0) { showToast('no changed parts to focus'); return; }
  state.selectedIds = new Set(ids);
  applyAllVisuals();
  focusPartIds(ids);
  renderPartsTree();
  renderInspector();
}
document.getElementById('btn-mark-baseline').addEventListener('click', markBaseline);
document.getElementById('btn-focus-changed').addEventListener('click', focusChangedParts);

// ============================================================================
// Instant STL / 3MF Export (server-backed + client-side BufferGeometry fallback)
// ============================================================================
function buildClientBinaryStl(recs) {
  let totalTris = 0;
  const meshes = [];
  for (const rec of recs) {
    const geo = rec.mesh?.geometry;
    const pos = geo?.attributes?.position;
    if (!pos) continue;
    const idx = geo.index;
    const triCount = idx ? Math.floor(idx.count / 3) : Math.floor(pos.count / 3);
    if (triCount <= 0) continue;
    totalTris += triCount;
    meshes.push({ pos, idx, triCount });
  }
  const buf = new ArrayBuffer(84 + totalTris * 50);
  const view = new DataView(buf);
  const header = 'Exported from CAD IDE';
  for (let i = 0; i < header.length; i++) view.setUint8(i, header.charCodeAt(i));
  view.setUint32(80, totalTris, true);

  let off = 84;
  for (const { pos, idx, triCount } of meshes) {
    for (let t = 0; t < triCount; t++) {
      const i0 = idx ? idx.getX(t * 3) : t * 3;
      const i1 = idx ? idx.getX(t * 3 + 1) : t * 3 + 1;
      const i2 = idx ? idx.getX(t * 3 + 2) : t * 3 + 2;
      const ax = pos.getX(i0), ay = pos.getY(i0), az = pos.getZ(i0);
      const bx = pos.getX(i1), by = pos.getY(i1), bz = pos.getZ(i1);
      const cx = pos.getX(i2), cy = pos.getY(i2), cz = pos.getZ(i2);
      const ux = bx - ax, uy = by - ay, uz = bz - az;
      const vx = cx - ax, vy = cy - ay, vz = cz - az;
      let nx = uy * vz - uz * vy;
      let ny = uz * vx - ux * vz;
      let nz = ux * vy - uy * vx;
      const len = Math.hypot(nx, ny, nz) || 1;
      nx /= len; ny /= len; nz /= len;
      view.setFloat32(off, nx, true);
      view.setFloat32(off + 4, ny, true);
      view.setFloat32(off + 8, nz, true);
      view.setFloat32(off + 12, ax, true);
      view.setFloat32(off + 16, ay, true);
      view.setFloat32(off + 20, az, true);
      view.setFloat32(off + 24, bx, true);
      view.setFloat32(off + 28, by, true);
      view.setFloat32(off + 32, bz, true);
      view.setFloat32(off + 36, cx, true);
      view.setFloat32(off + 40, cy, true);
      view.setFloat32(off + 44, cz, true);
      view.setUint16(off + 48, 0, true);
      off += 50;
    }
  }
  return new Blob([buf], { type: 'application/octet-stream' });
}

function triggerBlobDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

async function exportSelectedMesh(format = 'stl') {
  const ids = Array.from(state.selectedIds);
  if (ids.length === 0) {
    showToast('click a part first to export .stl');
    return;
  }
  const recs = ids.map(id => state.parts.get(id)).filter(Boolean);
  if (recs.length === 0) return;

  const oriented = document.getElementById('chk-export-oriented')?.checked !== false;
  const safeFirst = recs[0].meta.name.replace(/[^a-zA-Z0-9._-]/g, '_');
  const baseName = recs.length === 1 ? safeFirst : `${safeFirst}_plus_${recs.length - 1}`;
  const allServerStl = Boolean(state.currentModelId) && recs.every(r => (r.meta.format || '').toLowerCase() === 'stl');

  if (allServerStl) {
    try {
      const qs = new URLSearchParams({
        model: state.currentModelId,
        parts: ids.join(','),
        format,
        oriented: oriented ? '1' : '0',
      });
      const resp = await fetch(`/api/export?${qs.toString()}`);
      if (resp.ok) {
        const blob = await resp.blob();
        const orientHdr = resp.headers.get('X-Export-Oriented');
        const ext = format === '3mf' ? '3mf' : 'stl';
        const filename = `${baseName}.${ext}`;
        triggerBlobDownload(blob, filename);
        const tag = orientHdr === 'print' ? ' (print-bed)' : (orientHdr === 'assembly' ? ' (assembly)' : '');
        showToast(`exported ${filename}${tag}`);
        return;
      }
    } catch (err) {
      console.warn('Server export failed, falling back to client STL:', err);
    }
  }

  // Client-side binary STL fallback (works on local dropped files and .obj/.glb/.ply/.3mf)
  const blob = buildClientBinaryStl(recs);
  const filename = `${baseName}.stl`;
  triggerBlobDownload(blob, filename);
  showToast(format === '3mf' ? `exported ${filename} (client stl)` : `exported ${filename}`);
}

// Inspector actions
document.getElementById('btn-copy-name').addEventListener('click', () => {
  const names = Array.from(state.selectedIds).map(id => state.parts.get(id)?.meta.name).filter(Boolean);
  if (names.length) copyText(names.join(', '), `copied: ${names.join(', ')}`);
});
document.getElementById('btn-copy-ref').addEventListener('click', () => {
  const refs = Array.from(state.selectedIds).map(id => state.parts.get(id)).filter(Boolean).map(r => formatPartRef(r, true));
  if (refs.length) copyText(refs.join('\n'), 'copied full part reference');
});
document.getElementById('btn-export-stl').addEventListener('click', () => exportSelectedMesh('stl'));
document.getElementById('btn-export-3mf').addEventListener('click', () => exportSelectedMesh('3mf'));
document.getElementById('btn-hud-export-stl').addEventListener('click', () => exportSelectedMesh('stl'));
document.getElementById('btn-hud-export-3mf').addEventListener('click', () => exportSelectedMesh('3mf'));
document.getElementById('btn-hud-export-step')?.addEventListener('click', () => {
  if (!state.currentModelId) return;
  const ids = Array.from(state.selectedIds);
  const qs = new URLSearchParams({ model: state.currentModelId, format: 'step' });
  if (ids.length) qs.set('parts', ids.join(','));
  const a = document.createElement('a');
  a.href = `/api/export?${qs.toString()}`;
  a.download = '';
  document.body.appendChild(a);
  a.click();
  a.remove();
  showToast('downloading STEP source…');
});
document.getElementById('btn-hud-copy-name').addEventListener('click', () => {
  const names = Array.from(state.selectedIds).map(id => state.parts.get(id)?.meta.name).filter(Boolean);
  if (names.length) copyText(names.join(', '), `copied: ${names.join(', ')}`);
});
document.getElementById('btn-insp-focus').addEventListener('click', () => focusPartIds(Array.from(state.selectedIds)));
document.getElementById('btn-insp-isolate').addEventListener('click', isolateSelected);
document.getElementById('btn-insp-hide').addEventListener('click', hideSelected);
document.getElementById('btn-insp-ghost').addEventListener('click', ghostSelected);
document.getElementById('btn-insp-diff').addEventListener('click', toggleBeforeGhost);
document.getElementById('btn-insp-section').addEventListener('click', () => {
  snapSectionToSelected();
  switchRightTab('section');
});
document.getElementById('btn-add-request').addEventListener('click', addRequestForSelected);
document.getElementById('quick-note-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') addRequestForSelected();
});

document.getElementById('btn-copy-prompt').addEventListener('click', () => {
  copyText(buildPromptText(), 'ai change request copied');
});
document.getElementById('btn-clear-requests').addEventListener('click', () => {
  state.requests = [];
  renderRequestsPanel();
});

// Section controls
function snapSectionToBox(box) {
  if (!box || box.isEmpty()) return;
  const c = box.getCenter(new THREE.Vector3());
  for (const ax of ['x', 'y', 'z']) {
    const v = Math.round(c[ax] * 2) / 2;
    state.section[ax].value = v;
    state.section[ax].min = Math.min(state.section[ax].min, Math.floor(v - 10));
    state.section[ax].max = Math.max(state.section[ax].max, Math.ceil(v + 10));
  }
  if (!state.section.x.enabled && !state.section.y.enabled && !state.section.z.enabled) {
    state.section.x.enabled = true;
  }
  syncSectionUI();
  updateClippingPlanes();
}

function snapSectionToSelected() {
  if (state.selectedIds.size === 0) return;
  const box = new THREE.Box3();
  for (const id of state.selectedIds) {
    const rec = state.parts.get(id);
    if (!rec) continue;
    rec.mesh.updateMatrixWorld(true);
    box.union(rec.bbox.clone().applyMatrix4(rec.mesh.matrixWorld));
  }
  snapSectionToBox(box);
}

function clearAllSections() {
  for (const axis of ['x', 'y', 'z']) state.section[axis].enabled = false;
  state.section.face.enabled = false;
  state.section.face.arming = false;
  state.section.face.point = null;
  state.section.face.normal = null;
  state.section.face.label = '';
  document.getElementById('btn-section-face')?.classList.remove('active');
  if (canvas.style.cursor === 'crosshair' && !state.measureMode && !printabilityCtrl?.isWallProbeMode()) {
    canvas.style.cursor = 'default';
  }
  syncSectionUI();
  updateClippingPlanes();
}

document.getElementById('btn-section-snap-sel').addEventListener('click', snapSectionToSelected);
document.getElementById('btn-section-face')?.addEventListener('click', () => {
  state.section.face.arming = !state.section.face.arming;
  const btn = document.getElementById('btn-section-face');
  btn?.classList.toggle('active', state.section.face.arming);
  if (state.section.face.arming) {
    if (state.measureMode) setMeasureMode(false);
    canvas.style.cursor = 'crosshair';
    showToast('click any planar mesh face to slice');
  } else {
    canvas.style.cursor = 'default';
  }
});
document.getElementById('btn-section-reset').addEventListener('click', clearAllSections);
document.getElementById('btn-section-hud-clear').addEventListener('click', clearAllSections);
document.getElementById('chk-section-helpers').addEventListener('change', (e) => {
  state.section.showHelpers = e.target.checked;
  updateClippingPlanes();
});
document.getElementById('chk-section-interior').addEventListener('change', (e) => {
  state.section.tintInterior = e.target.checked;
  updateClippingPlanes();
});

document.querySelectorAll('[data-sec-preset]').forEach(btn => {
  btn.addEventListener('click', () => {
    const p = btn.dataset.secPreset;
    for (const ax of ['x', 'y', 'z']) state.section[ax].enabled = false;
    if (p === 'x0') { state.section.x.enabled = true; state.section.x.value = 0; }
    else if (p === 'y0') { state.section.y.enabled = true; state.section.y.value = 0; }
    else if (p === 'zmid') { state.section.z.enabled = true; state.section.z.value = Math.round(state.center.z * 2) / 2; }
    else if (p === 'corner') {
      state.section.x.enabled = true; state.section.x.value = Math.round(state.center.x * 2) / 2;
      state.section.y.enabled = true; state.section.y.value = Math.round(state.center.y * 2) / 2;
    }
    syncSectionUI();
    updateClippingPlanes();
  });
});

for (const axis of ['x', 'y', 'z']) {
  const onEl = document.getElementById(`sec-${axis}-on`);
  const slider = document.getElementById(`sec-${axis}-slider`);
  const num = document.getElementById(`sec-${axis}-num`);
  const flipBtn = document.getElementById(`sec-${axis}-flip`);

  onEl.addEventListener('change', () => { state.section[axis].enabled = onEl.checked; syncSectionUI(); updateClippingPlanes(); });
  slider.addEventListener('input', () => { state.section[axis].value = Number(slider.value); state.section[axis].enabled = true; syncSectionUI(); updateClippingPlanes(); });
  num.addEventListener('change', () => {
    const v = Number(num.value);
    if (!Number.isNaN(v)) { state.section[axis].value = v; state.section[axis].enabled = true; syncSectionUI(); updateClippingPlanes(); }
  });
  flipBtn.addEventListener('click', () => { state.section[axis].flip = !state.section[axis].flip; state.section[axis].enabled = true; syncSectionUI(); updateClippingPlanes(); });
}

document.querySelectorAll('[data-nudge]').forEach(btn => {
  btn.addEventListener('click', () => {
    const axis = btn.dataset.nudge;
    const delta = Number(btn.dataset.delta);
    state.section[axis].value = Math.round((state.section[axis].value + delta) * 10) / 10;
    state.section[axis].enabled = true;
    syncSectionUI();
    updateClippingPlanes();
  });
});

// ============================================================================
// Drag & Drop Local CAD Files
// ============================================================================
const dropOverlay = document.getElementById('drop-overlay');
let dragDepth = 0;
window.addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth++; dropOverlay.classList.remove('hidden'); });
window.addEventListener('dragover', (e) => { e.preventDefault(); });
window.addEventListener('dragleave', () => { dragDepth--; if (dragDepth <= 0) { dragDepth = 0; dropOverlay.classList.add('hidden'); } });
window.addEventListener('drop', async (e) => {
  e.preventDefault();
  dragDepth = 0;
  dropOverlay.classList.add('hidden');
  const files = Array.from(e.dataTransfer?.files || []);
  if (files.length === 0) return;

  loadSeq++;
  disconnectSSE();
  clearScene();
  hardwarePanel.setModel('', null);
  partIdentityCtrl?.setBom(null, null);
  emptyWorkspaceEl.classList.add('hidden');
  state.currentModelId = null;
  state.currentModelMeta = { label: `Dropped (${files.length} files)` };
  livePill.className = 'live-pill';
  liveText.textContent = 'local drop';

  for (const f of files) {
    const ext = f.name.split('.').pop().toLowerCase();
    const stem = f.name.replace(/\.[^.]+$/, '');
    const blobUrl = URL.createObjectURL(f);
    try {
      const res = await fetchGeometry(blobUrl, ext);
      if (res && res.multiMeshes) {
        res.multiMeshes.forEach((sub, idx) => {
          if (!sub.geometry) return;
          addOrUpdatePartMesh({
            id: `${f.name}::${idx}`,
            name: sub.name || `${stem}_${idx}`,
            file: f.name,
            format: ext,
            group: stem,
            color: '#7c98b3',
            mtimeMs: f.lastModified,
          }, sub.geometry, false);
        });
      } else if (res) {
        addOrUpdatePartMesh({
          id: f.name,
          name: stem,
          file: f.name,
          format: ext,
          group: 'Dropped',
          color: '#7c98b3',
          mtimeMs: f.lastModified,
        }, res, false);
      }
    } catch (err) {
      console.warn('Drop load failed:', f.name, err);
    } finally {
      URL.revokeObjectURL(blobUrl);
    }
  }
  syncPartIndex();
  recomputeBounds(true);
  rebuildGrid();
  fitCamera('iso', false);
  renderPartsTree();
  renderChangesPanel();
  updateChangedBadges();
  renderInspector();
  emitPartsChanged({ modelId: null, initial: true, added: Array.from(state.parts.keys()), modified: [], removed: [] });
  emitModelLoaded({ modelId: null, meta: state.currentModelMeta, parts: Array.from(state.parts.values()) });
});

// ============================================================================
// Keyboard Shortcuts
// ============================================================================
function isAnyModalOpen() {
  return Boolean(
    document.querySelector('dialog[open]') ||
    commandPalette?.isOpen() ||
    !helpModal.classList.contains('hidden') ||
    !openModal.classList.contains('hidden')
  );
}

window.addEventListener('keydown', (e) => {
  if (document.querySelector('dialog[open]')) return; // the browser handles its keys
  const active = document.activeElement;
  const tag = active?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || active?.isContentEditable) {
    if (e.key === 'Escape') active.blur();
    return;
  }
  if (e.key === 'Escape') {
    if (commandPalette?.isOpen()) commandPalette.close();
    else if (bookmarks.isOpen()) bookmarks.close();
    else if (buildBar.isOpen()) buildBar.close();
    else if (!helpModal.classList.contains('hidden')) closeHelpModal();
    else if (!openModal.classList.contains('hidden')) closeOpenModal();
    else if (state.section.face.arming) {
      state.section.face.arming = false;
      document.getElementById('btn-section-face')?.classList.remove('active');
      canvas.style.cursor = 'default';
    }
    else if (state.measureMode) setMeasureMode(false);
    else if (printabilityCtrl?.isWallProbeMode()) printabilityCtrl.setWallProbeMode(false);
    else {
      state.selectedIds.clear();
      clickPin.visible = false;
      applyAllVisuals();
      renderPartsTree();
      renderInspector();
    }
    return;
  }

  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (commandPalette?.isOpen() || !openModal.classList.contains('hidden')) return;
  if (!helpModal.classList.contains('hidden')) {
    if (e.key === '?') closeHelpModal();
    return;
  }

  if (e.key === 'Tab' && !e.shiftKey) {
    e.preventDefault();
    partStudio?.toggle();
    return;
  }
  if (e.key === '/') {
    e.preventDefault();
    if (document.getElementById('left-tab-bom').classList.contains('active')) hardwarePanel.focus();
    else if (document.getElementById('left-tab-verify')?.classList.contains('active')) verifyPanel.focus();
    else searchInput.focus();
    return;
  }
  if (e.key === '?') { helpModal.classList.toggle('hidden'); return; }
  if (e.key === '[') { document.getElementById('left-panel').classList.toggle('collapsed'); resizeViewport(); return; }
  if (e.key === ']') { document.getElementById('right-panel').classList.toggle('collapsed'); resizeViewport(); return; }

  const k = e.key.toLowerCase();
  if (k === 'f' && e.shiftKey) fitCamera('fit', true);
  else if (k === 'f') {
    if (state.selectedIds.size > 0) focusPartIds(Array.from(state.selectedIds));
    else fitCamera('fit', true);
  }
  else if (k === 'i') isolateSelected();
  else if (k === 'h') hideSelected();
  else if (k === 'a') showAllParts();
  else if (k === 'g') ghostSelected();
  else if (k === 'o') setProjection(state.projection === 'persp' ? 'ortho' : 'persp');
  else if (k === 'x') document.getElementById('btn-tool-section').click();
  else if (k === 'm') setMeasureMode(!state.measureMode);
  else if (k === 'c') toggleHighlightChanged();
  else if (k === 'd') toggleBeforeGhost();
  else if (k === 'b') toggleFasteners();
  else if (k === 'e') exportSelectedMesh('stl');
  else if (k === 'r') buildBar.toggle();
});

// ============================================================================
// Interactive Clickable Axis Triad
// ============================================================================
function drawTriad() {
  const w = triadCanvas.width;
  const h = triadCanvas.height;
  triadCtx.clearRect(0, 0, w, h);

  const pal = getPalette();
  const cx = w / 2;
  const cy = h / 2;
  const len = 32;

  // Subtle architectural compass ring
  triadCtx.beginPath();
  triadCtx.arc(cx, cy, 44, 0, Math.PI * 2);
  triadCtx.strokeStyle = state.theme === 'dark' ? 'rgba(242,240,235,0.10)' : 'rgba(23,22,19,0.10)';
  triadCtx.lineWidth = 1;
  triadCtx.stroke();

  const invQuat = activeCamera.quaternion.clone().invert();
  const axes = [
    { key: 'x', label: 'X', preset: 'right', vec: new THREE.Vector3(1, 0, 0), color: pal.axisX, positive: true },
    { key: '-x', label: '-X', preset: 'left', vec: new THREE.Vector3(-1, 0, 0), color: pal.axisX, positive: false },
    { key: 'y', label: 'Y', preset: 'back', vec: new THREE.Vector3(0, 1, 0), color: pal.axisY, positive: true },
    { key: '-y', label: '-Y', preset: 'front', vec: new THREE.Vector3(0, -1, 0), color: pal.axisY, positive: false },
    { key: 'z', label: 'Z', preset: 'top', vec: new THREE.Vector3(0, 0, 1), color: pal.axisZ, positive: true },
    { key: '-z', label: '-Z', preset: 'bottom', vec: new THREE.Vector3(0, 0, -1), color: pal.axisZ, positive: false },
  ];
  for (const a of axes) a.vec.applyQuaternion(invQuat);
  axes.sort((a, b) => a.vec.z - b.vec.z);

  const handles = [];
  for (const a of axes) {
    const ex = cx + a.vec.x * len;
    const ey = cy - a.vec.y * len;
    const hovered = state.triadHover === a.key;

    if (a.positive) {
      triadCtx.beginPath();
      triadCtx.moveTo(cx, cy);
      triadCtx.lineTo(ex, ey);
      triadCtx.strokeStyle = a.color;
      triadCtx.lineWidth = hovered ? 2.6 : 1.9;
      triadCtx.stroke();

      triadCtx.beginPath();
      triadCtx.arc(ex, ey, hovered ? 9.5 : 8, 0, Math.PI * 2);
      triadCtx.fillStyle = a.color;
      triadCtx.fill();

      triadCtx.fillStyle = '#ffffff';
      triadCtx.font = '700 9.5px "JetBrains Mono", monospace';
      triadCtx.textAlign = 'center';
      triadCtx.textBaseline = 'middle';
      triadCtx.fillText(a.label, ex, ey + 0.5);
      handles.push({ key: a.key, preset: a.preset, x: ex, y: ey, r: 10 });
    } else {
      triadCtx.beginPath();
      triadCtx.arc(ex, ey, hovered ? 6 : 4, 0, Math.PI * 2);
      triadCtx.fillStyle = state.theme === 'dark' ? '#191917' : '#efede8';
      triadCtx.fill();
      triadCtx.strokeStyle = a.color;
      triadCtx.lineWidth = 1.4;
      triadCtx.stroke();
      handles.push({ key: a.key, preset: a.preset, x: ex, y: ey, r: 7 });
    }
  }
  state.triadHandles = handles;
}

function hitTestTriad(e) {
  const rect = triadCanvas.getBoundingClientRect();
  const x = (e.clientX - rect.left) * (triadCanvas.width / rect.width);
  const y = (e.clientY - rect.top) * (triadCanvas.height / rect.height);
  // Check front-most first
  for (let i = state.triadHandles.length - 1; i >= 0; i--) {
    const h = state.triadHandles[i];
    if (Math.hypot(x - h.x, y - h.y) <= h.r + 2) return h;
  }
  return null;
}

triadCanvas.addEventListener('pointermove', (e) => {
  const h = hitTestTriad(e);
  const next = h ? h.key : null;
  if (next !== state.triadHover) {
    state.triadHover = next;
    requestRender();
  }
  triadCanvas.style.cursor = h ? 'pointer' : 'default';
});
triadCanvas.addEventListener('pointerleave', () => {
  if (state.triadHover !== null) {
    state.triadHover = null;
    requestRender();
  }
});
triadCanvas.addEventListener('click', (e) => {
  const h = hitTestTriad(e);
  if (h) fitCamera(h.preset, true);
});

// ============================================================================
// Resize & Render Loop
// ============================================================================
function resizeViewport() {
  const w = Math.max(1, viewportWrap.clientWidth);
  const h = Math.max(1, viewportWrap.clientHeight);
  renderer.setSize(w, h, false);
  const aspect = w / h;
  perspCamera.aspect = aspect;
  perspCamera.updateProjectionMatrix();
  const halfH = (orthoCamera.top - orthoCamera.bottom) / 2;
  orthoCamera.left = -halfH * aspect;
  orthoCamera.right = halfH * aspect;
  orthoCamera.updateProjectionMatrix();
  requestRender();
}

const ro = new ResizeObserver(resizeViewport);
ro.observe(viewportWrap);
resizeViewport();

const _lastTriadQuat = new THREE.Quaternion(NaN, NaN, NaN, NaN);
let _lastTriadHover = null;
let _lastExplodeNonZero = false;

function animate() {
  requestAnimationFrame(animate);

  let needsRender = state.renderDirty;
  state.renderDirty = false;

  // Smooth camera transition easing
  if (state.camAnim) {
    const a = state.camAnim;
    const raw = Math.min(1, (performance.now() - a.start) / a.duration);
    const t = 1 - Math.pow(1 - raw, 3); // cubic-out
    activeCamera.position.lerpVectors(a.fromPos, a.toPos, t);
    controls.target.lerpVectors(a.fromTarget, a.toTarget, t);
    if (state.projection === 'ortho' && a.toHalfH != null) {
      const halfH = THREE.MathUtils.lerp(a.fromHalfH, a.toHalfH, t);
      const aspect = viewportWrap.clientWidth / Math.max(1, viewportWrap.clientHeight);
      orthoCamera.left = -halfH * aspect;
      orthoCamera.right = halfH * aspect;
      orthoCamera.top = halfH;
      orthoCamera.bottom = -halfH;
      orthoCamera.zoom = 1;
      orthoCamera.updateProjectionMatrix();
    }
    if (raw >= 1) state.camAnim = null;
    controls.updateView();
    needsRender = true;
  } else if (controls.update()) {
    needsRender = true;
  }

  const now = performance.now();
  let flashActive = false;
  for (const rec of state.parts.values()) {
    if (rec.flashUntil > 0) {
      flashActive = true;
      if (rec.flashUntil <= now) {
        rec.flashUntil = 0;
        applyPartVisual(rec);
      } else {
        applyPartVisual(rec);
      }
    }
  }
  if (flashActive) needsRender = true;

  const explodeNonZero = (explodeCtrl?.getFactor() ?? 0) > 0;
  if (explodeNonZero !== _lastExplodeNonZero) {
    _lastExplodeNonZero = explodeNonZero;
    needsRender = true;
  }

  const triadChanged =
    !_lastTriadQuat.equals(activeCamera.quaternion) ||
    state.triadHover !== _lastTriadHover ||
    needsRender;

  if (needsRender) {
    cords.display(explodeNonZero);
    wiring.display(explodeNonZero);
    renderer.render(scene, activeCamera);
    printabilityCtrl?.updateHudPositions(activeCamera, viewportWrap);
  }

  if (triadChanged) {
    _lastTriadQuat.copy(activeCamera.quaternion);
    _lastTriadHover = state.triadHover;
    drawTriad();
  }
}
animate();

// ============================================================================
// Viewer Feature Facade (viewerApi)
// ============================================================================
const viewerApi = {
  getParts: () => Array.from(state.parts.values()),
  getPartByName: (name) => Array.from(state.parts.values()).find(r => r.meta.name === name) || null,
  selectParts(ids) {
    const valid = Array.from(ids || []).filter(id => state.parts.has(id));
    state.selectedIds = new Set(valid);
    state.lastClickPartId = valid.length ? valid[valid.length - 1] : null;
    state.lastClickPoint = null;
    clickPin.visible = false;
    applyAllVisuals();
    renderPartsTree();
    renderInspector();
  },
  focusParts: (ids) => focusPartIds(Array.from(ids || [])),
  setPartTint(id, colorOrNull) {
    const rec = state.parts.get(id);
    if (!rec) return;
    rec.tintColor = colorOrNull ? new THREE.Color(colorOrNull) : null;
    applyPartVisual(rec);
  },
  snapSectionToBox: (box3) => snapSectionToBox(box3),
  addChangeRequest(text) {
    const note = String(text ?? '').trim();
    if (!note) return;
    const ids = Array.from(state.selectedIds);
    const rec = ids.length ? state.parts.get(ids[ids.length - 1]) : null;
    const sizeVec = rec ? rec.size : state.bounds.getSize(new THREE.Vector3());
    const centerVec = rec ? rec.center : state.center;
    state.requests.push({
      uid: crypto.randomUUID ? crypto.randomUUID() : String(Date.now() + Math.random()),
      partId: rec ? rec.id : null,
      partName: rec ? rec.meta.name : (state.currentModelMeta?.label || 'Assembly'),
      group: rec ? rec.meta.group : 'Assembly',
      file: rec ? `${state.currentModelMeta?.label || ''}/${rec.meta.file}` : (state.currentModelMeta?.label || ''),
      source: rec?.meta.source || null,
      bboxText: `${sizeVec.x.toFixed(1)}×${sizeVec.y.toFixed(1)}×${sizeVec.z.toFixed(1)} mm`,
      centerText: `[${centerVec.x.toFixed(1)}, ${centerVec.y.toFixed(1)}, ${centerVec.z.toFixed(1)}] mm`,
      point: null,
      sectionText: getActiveSectionSummary(),
      note,
    });
    renderRequestsPanel();
    persistRequestToServer({
      text: [note, getActiveSectionSummary() && `Section: ${getActiveSectionSummary()}`].filter(Boolean).join('\n'),
      parts: rec ? [rec.meta.name] : [],
    });
    showToast(`added to requests (${state.requests.length} total)`);
  },
  captureView() {
    const visibleNames = [], hiddenNames = [];
    for (const rec of state.parts.values()) {
      (rec.visible ? visibleNames : hiddenNames).push(rec.meta.name);
    }
    const useIso = hiddenNames.length > 0 && visibleNames.length > 0 && visibleNames.length <= hiddenNames.length;
    const snap = {
      camera: {
        position: activeCamera.position.toArray(),
        target: controls.target.toArray(),
        projection: state.projection,
        orthoZoom: orthoCamera.zoom,
        orthoHalfH: (orthoCamera.top - orthoCamera.bottom) / (2 * orthoCamera.zoom),
      },
      section: {
        x: { enabled: state.section.x.enabled, value: state.section.x.value, flip: state.section.x.flip },
        y: { enabled: state.section.y.enabled, value: state.section.y.value, flip: state.section.y.flip },
        z: { enabled: state.section.z.enabled, value: state.section.z.value, flip: state.section.z.flip },
        showHelpers: state.section.showHelpers,
        tintInterior: state.section.tintInterior,
      },
      hidden: useIso ? [] : hiddenNames,
      isolated: useIso ? visibleNames : [],
      showFasteners: state.showFasteners,
    };
    if (state.kinematics?.type === 'daedalus-r8') {
      snap.pose = { ...state.pose };
    }
    return snap;
  },
  applyView(snap, { animate = true } = {}) {
    if (!snap || typeof snap !== 'object') return;
    if (snap.pose && typeof snap.pose === 'object' && state.kinematics?.type === 'daedalus-r8') {
      setPose(snap.pose, { openPanel: false });
    }
    if (snap.section && typeof snap.section === 'object') {
      for (const ax of ['x', 'y', 'z']) {
        const s = snap.section[ax];
        state.section[ax].enabled = Boolean(s?.enabled);
        if (typeof s?.value === 'number' && Number.isFinite(s.value)) {
          state.section[ax].value = s.value;
          state.section[ax].min = Math.min(state.section[ax].min, Math.floor(s.value));
          state.section[ax].max = Math.max(state.section[ax].max, Math.ceil(s.value));
        }
        state.section[ax].flip = Boolean(s?.flip);
      }
      if (typeof snap.section.showHelpers === 'boolean') state.section.showHelpers = snap.section.showHelpers;
      if (typeof snap.section.tintInterior === 'boolean') state.section.tintInterior = snap.section.tintInterior;
      syncSectionUI();
      updateClippingPlanes();
    }
    if (Array.isArray(snap.isolated) || Array.isArray(snap.hidden)) {
      const isoSet = new Set(Array.isArray(snap.isolated) ? snap.isolated : []);
      const hidSet = new Set(Array.isArray(snap.hidden) ? snap.hidden : []);
      const hasIsoMatch = isoSet.size > 0 && Array.from(state.parts.values()).some(r => isoSet.has(r.meta.name));
      for (const rec of state.parts.values()) {
        rec.visible = hasIsoMatch
          ? (isoSet.has(rec.meta.name) && !hidSet.has(rec.meta.name))
          : !hidSet.has(rec.meta.name);
      }
    }
    if (typeof snap.showFasteners === 'boolean') {
      state.showFasteners = snap.showFasteners;
      document.getElementById('btn-toggle-fasteners')?.setAttribute('aria-pressed', String(state.showFasteners));
    }
    applyAllVisuals();
    renderPartsTree();
    const cam = snap.camera;
    if (cam && Array.isArray(cam.position) && Array.isArray(cam.target)) {
      setProjection(cam.projection === 'ortho' ? 'ortho' : 'persp');
      const toPos = new THREE.Vector3(...cam.position);
      const toTarget = new THREE.Vector3(...cam.target);
      let toHalfH = null;
      if (state.projection === 'ortho') {
        if (Number.isFinite(cam.orthoHalfH) && cam.orthoHalfH > 0) {
          toHalfH = cam.orthoHalfH;
        } else {
          const dist = Math.max(toPos.distanceTo(toTarget), 1);
          const z = Number.isFinite(cam.orthoZoom) && cam.orthoZoom > 0 ? cam.orthoZoom : 1;
          toHalfH = (Math.tan(THREE.MathUtils.degToRad(perspCamera.fov * 0.5)) * dist) / z;
        }
      }
      animateCameraTo(toPos, toTarget, toHalfH, animate);
    }
  },
  getKinematics: () => state.kinematics,
  hasKinematics: () => Boolean(state.kinematics && state.kinematics.type === 'daedalus-r8'),
  getPose: () => ({ ...state.pose }),
  getPoseMatrices: () => currentPoseMatrices,
  getAssemblyBounds: () => ({ bounds: state.bounds, center: state.center, radius: state.radius }),
  getSelectedPartNames: () => Array.from(state.selectedIds).map(id => state.parts.get(id)?.meta.name).filter(Boolean),
  getSelectedParts: () => Array.from(state.selectedIds).map(id => state.parts.get(id)).filter(Boolean),
  getPrimarySelectedPart: () => {
    const ids = Array.from(state.selectedIds);
    return ids.length ? (state.parts.get(ids[ids.length - 1]) || null) : null;
  },
  locatePartsByName(names, { focus = true, isolate = false } = {}) {
    const wanted = new Set(Array.isArray(names) ? names : []);
    const matches = Array.from(state.parts.values()).filter(rec => wanted.has(rec.meta.name));
    if (!matches.length) {
      showToast('Matching meshes are not loaded yet');
      return false;
    }
    if (!state.showFasteners && matches.some(rec => isPartFastener(rec))) {
      state.showFasteners = true;
      document.getElementById('btn-toggle-fasteners')?.setAttribute('aria-pressed', 'true');
    }
    for (const rec of matches) {
      rec.visible = true;
      rec.ghosted = false;
    }
    const ids = matches.map(rec => rec.id);
    state.selectedIds = new Set(ids);
    state.lastClickPartId = ids[ids.length - 1];
    state.lastClickPoint = null;
    clickPin.visible = false;
    if (isolate) {
      isolateSelected();
    } else {
      applyAllVisuals();
      renderPartsTree();
      renderInspector();
    }
    if (focus) focusPartIds(ids);
    if (matches.length !== wanted.size) showToast('Some matching meshes are still loading');
    return true;
  },
  showInBom: (itemName) => {
    switchLeftTab('bom');
    return hardwarePanel.revealItem(itemName);
  },
  copyText: (text, label) => copyText(text, label),
  getPrintInfo: (partName) => {
    const d = printabilityCtrl?.getData?.();
    return d?.available ? (d.byPart?.[partName] || null) : null;
  },
  notifyPrintDataReady: () => { partIdentityCtrl?.refresh(); },
  getCurrentModelId: () => state.currentModelId,
  getActiveClipPlanes: () => getActiveClipPlanes(),
  getPalette: () => getPalette(),
  isModalOpen: () => isAnyModalOpen(),
  isMeasureMode: () => state.measureMode,
  setMeasureMode: (on) => setMeasureMode(on),
  requestRender: () => requestRender(),
  setCanvasCursor: (cursor) => { canvas.style.cursor = cursor || 'default'; },
  isPartFastener: (rec) => isPartFastener(rec),
  updateSelectionBox: () => updateSelectionBox(),
  refreshInspector: () => renderInspector(),
  setPose: (pose, opts) => setPose(pose, opts),
  switchRightTab: (tab) => switchRightTab(tab),
  onModelLoaded: (cb) => { modelLoadedListeners.add(cb); return () => modelLoadedListeners.delete(cb); },
  onPartsChanged: (cb) => { partsChangedListeners.add(cb); return () => partsChangedListeners.delete(cb); },
  onVerifyChanged: (cb) => { verifyChangedListeners.add(cb); return () => verifyChangedListeners.delete(cb); },
  onPoseChanged: (cb) => { poseChangedListeners.add(cb); return () => poseChangedListeners.delete(cb); },
  onKinematicsChanged: (cb) => { kinematicsChangedListeners.add(cb); return () => kinematicsChangedListeners.delete(cb); },
  onInsertionChanged: (cb) => { insertionChangedListeners.add(cb); return () => insertionChangedListeners.delete(cb); },
  onPrintabilityChanged: (cb) => { printabilityChangedListeners.add(cb); return () => printabilityChangedListeners.delete(cb); },
  onSelectionChanged: (cb) => { selectionChangedListeners.add(cb); return () => selectionChangedListeners.delete(cb); },
  onBuildStatus: (cb) => { buildStatusListeners.add(cb); return () => buildStatusListeners.delete(cb); },
  showToast: (msg, action = null) => showToast(msg, action),
  setCordRadius(r) { cords.setRadius(r); refreshCords(); },
  setCordColors(map) { cords.setColors(map); refreshCords(); },
  setRenderMode: (mode) => setRenderMode(mode),
  // World mm -> viewport CSS pixels [x, y, depth] for the current camera (overlay drawing).
  project(points) {
    const r = renderer.domElement.getBoundingClientRect();
    activeCamera.updateMatrixWorld();
    return Array.from(points || []).map((p) => {
      const v = new THREE.Vector3(...p).project(activeCamera);
      return [r.left + (v.x + 1) / 2 * r.width, r.top + (1 - v.y) / 2 * r.height, v.z];
    });
  },
};
// Automation hook for headless scripts (frame-by-frame pose renders, screenshots).
window.cadIde = viewerApi;
// Scripted renders (viewer/scripts/reels) reach the scene for shadows and lighting.
viewerApi.internals = { THREE, renderer, scene, keyLight, fillLight, rimLight, hemiLight, getGrid: () => gridHelper, getCamera: () => activeCamera };

explodeCtrl = createExplodeController(viewerApi);
printabilityCtrl = createPrintabilityController(viewerApi);
partIdentityCtrl = createPartIdentityController(viewerApi);
measureCtrl = createMeasureController({
  THREE,
  scene,
  getCamera: () => activeCamera,
  // The viewer's own pick: right for both projections, and blind to hidden and cut-away geometry.
  pick: (x, y) => {
    const hit = pickAtClient(x, y);
    return hit && { mesh: state.parts.get(hit.partId).mesh, point: hit.point, faceNormal: hit.faceNormal };
  },
  getPanelEl: () => null,
  requestRender,
  onPinToRequest: (summary, partNames) => sendMeasureTextToRequest(summary, partNames),
});
robotPanelCtrl = createRobotPanelController({
  THREE,
  scene,
  getModelId: () => state.currentModelId,
  getParts: () => state.parts,
  getPanelEl: () => document.getElementById('robot-panel-root'),
  requestRender,
  onSelectParts: (names) => viewerApi.locatePartsByName(names),
  onToast: (msg) => showToast(msg),
  onCaptureViewport: (tag) => captureAndUploadViewport({ name: tag }),
  onPose: setRobotPose,
  onStatus: ({ gates, requests }) => updateRobotTabBadge(gates,
    requests.filter((r) => r.status === 'queued' || r.status === 'in_progress').length),
});
robotPanelCtrl.mount(document.getElementById('robot-panel-root'));
partStudio = createPartStudio({
  THREE,
  state,
  canvas,
  viewportWrap,
  controls,
  renderer,
  getCamera: () => activeCamera,
  getOrthoHalfH: () => (orthoCamera.top - orthoCamera.bottom) / (2 * orthoCamera.zoom),
  renderNow: () => renderer.render(scene, activeCamera),
  pickAtClient,
  setProjection,
  animateCameraTo,
  applyAllVisuals,
  renderPartsTree,
  selectPart: (id, opts) => selectPart(id, opts),
  showToast,
  copyText,
  setClickPinVisible: (v) => { clickPin.visible = v; },
  getExplode: () => explodeCtrl?.getFactor() ?? 0,
  setExplode: (f) => explodeCtrl?.setFactor(f),
  onPartView: (on) => robotPanelCtrl.setVisible(!on),
  addSketchRequest(req) {
    state.requests.push({
      uid: crypto.randomUUID ? crypto.randomUUID() : String(Date.now() + Math.random()),
      kind: 'sketch',
      ...req,
    });
    renderRequestsPanel();
    persistRequestToServer({
      text: req.promptText || req.note || `Sketch "${req.sketchName || 'sketch'}"`,
      parts: req.partName ? [req.partName] : [],
      kind: 'sketch',
    });
    switchRightTab('requests');
  },
});
viewerApi.partStudio = partStudio;
document.getElementById('btn-hud-part-view')?.addEventListener('click', () => partStudio.toggle());
const bookmarks = createBookmarksController(viewerApi);
const verifyPanel = createVerifyPanel(viewerApi);
posePanel = createPosePanel(viewerApi);
const buildBar = createBuildBar(viewerApi);
commandPalette = createCommandPalette();

// Register Command Palette providers
commandPalette.registerProvider('parts', () => {
  const items = [];
  for (const id of state.partOrder) {
    const rec = state.parts.get(id);
    if (!rec) continue;
    const subBits = [rec.meta.group];
    if (rec.meta.source) subBits.push(rec.meta.source);
    items.push({
      id: `part:${rec.id}`,
      title: rec.meta.name,
      subtitle: subBits.join(' · '),
      category: 'Part',
      run: () => {
        rec.visible = true;
        selectPart(rec.id, { additive: false });
        focusPartIds([rec.id]);
      },
      altRun: () => {
        selectPart(rec.id, { additive: false });
        isolateSelected();
        focusPartIds([rec.id]);
      },
    });
  }
  return items;
});

commandPalette.registerProvider('groups', () => {
  const byGroup = new Map();
  for (const id of state.partOrder) {
    const rec = state.parts.get(id);
    if (!rec) continue;
    const gName = rec.meta.group || 'Parts';
    if (!byGroup.has(gName)) byGroup.set(gName, []);
    byGroup.get(gName).push(rec.id);
  }
  const items = [];
  for (const [gName, ids] of byGroup) {
    items.push({
      id: `group:${gName}`,
      title: gName,
      subtitle: `${ids.length} ${ids.length === 1 ? 'part' : 'parts'}`,
      category: 'Group',
      run: () => {
        for (const id of ids) {
          const r = state.parts.get(id);
          if (r) r.visible = true;
        }
        viewerApi.selectParts(ids);
        viewerApi.focusParts(ids);
      },
      altRun: () => {
        viewerApi.selectParts(ids);
        isolateSelected();
        viewerApi.focusParts(ids);
      },
    });
  }
  return items;
});

commandPalette.registerProvider('actions', () => [
  { id: 'act:design', title: 'Design: Cards, Checks and Trials', subtitle: 'Open the design review', category: 'Action', run: () => switchLeftTab('design') },
  { id: 'act:flat', title: 'Sheet: Flat Pattern', subtitle: 'Flat pattern of the selected part', category: 'Action', run: () => switchRightTab('flat') },
  { id: 'act:part-maker', title: 'New build123d Part…', subtitle: 'Write a part script and build it', category: 'Action', run: () => partMaker.open() },

  // Camera view presets
  { id: 'act:cam:iso', title: 'View: Isometric', subtitle: 'Reset camera to isometric angle', category: 'Action', run: () => fitCamera('iso', true) },
  { id: 'act:cam:front', title: 'View: Front', subtitle: 'Snap camera to front view', category: 'Action', run: () => fitCamera('front', true) },
  { id: 'act:cam:back', title: 'View: Back', subtitle: 'Snap camera to back view', category: 'Action', run: () => fitCamera('back', true) },
  { id: 'act:cam:right', title: 'View: Right', subtitle: 'Snap camera to right view', category: 'Action', run: () => fitCamera('right', true) },
  { id: 'act:cam:left', title: 'View: Left', subtitle: 'Snap camera to left view', category: 'Action', run: () => fitCamera('left', true) },
  { id: 'act:cam:top', title: 'View: Top', subtitle: 'Snap camera to top view', category: 'Action', run: () => fitCamera('top', true) },
  { id: 'act:cam:bottom', title: 'View: Bottom', subtitle: 'Snap camera to bottom view', category: 'Action', run: () => fitCamera('bottom', true) },
  { id: 'act:cam:fit', title: 'View: Fit Assembly', subtitle: 'Frame entire assembly in viewport', category: 'Action', shortcut: 'Shift+F', run: () => fitCamera('fit', true) },
  { id: 'act:proj', title: `Projection: Switch to ${state.projection === 'persp' ? 'Orthographic' : 'Perspective'}`, subtitle: 'Toggle Perspective / Orthographic camera', category: 'Action', shortcut: 'O', run: () => setProjection(state.projection === 'persp' ? 'ortho' : 'persp') },
  { id: 'act:up-axis', title: `Up Axis: Switch to ${state.upAxis === 'Z' ? 'Y-Up' : 'Z-Up'}`, subtitle: 'Toggle Z-Up / Y-Up orientation', category: 'Action', run: () => setUpAxis(state.upAxis === 'Z' ? 'Y' : 'Z', true) },

  // Shading modes
  { id: 'act:mode:shaded', title: 'Shading: Shaded', subtitle: 'Standard shaded PBR viewport mode', category: 'Action', run: () => setRenderMode('shaded') },
  { id: 'act:mode:edges', title: 'Shading: Edges', subtitle: 'Shaded with crisp feature edge lines', category: 'Action', run: () => setRenderMode('edges') },
  { id: 'act:mode:xray', title: 'Shading: X-Ray', subtitle: 'Translucent x-ray viewport mode', category: 'Action', run: () => setRenderMode('xray') },
  { id: 'act:mode:wire', title: 'Shading: Wireframe', subtitle: 'Triangle mesh wireframe mode', category: 'Action', run: () => setRenderMode('wire') },

  // Section viewer
  { id: 'act:section:toggle', title: 'Section: Open / Toggle Cutaway', subtitle: 'Open Section tab and enable X cutaway if inactive', category: 'Action', shortcut: 'X', run: () => openSectionTool() },
  { id: 'act:section:snap', title: 'Section: Snap to Selected', subtitle: 'Align X/Y/Z section planes to selected parts', category: 'Action', run: () => { snapSectionToSelected(); switchRightTab('section'); } },
  { id: 'act:section:clear', title: 'Section: Clear All Cuts', subtitle: 'Disable all X/Y/Z clipping planes', category: 'Action', run: () => clearAllSections() },

  // Measure, fasteners, changes, before-ghost
  { id: 'act:measure', title: state.measureMode ? 'Measure: Exit Measure Mode' : 'Measure: Point-to-Point Distance', subtitle: 'Measure Euclidean distance & ΔX/ΔY/ΔZ (mm)', category: 'Action', shortcut: 'M', run: () => setMeasureMode(!state.measureMode) },
  { id: 'act:fasteners', title: state.showFasteners ? 'Fasteners: Hide Screws & Nuts' : 'Fasteners: Show Screws & Nuts', subtitle: 'Toggle visibility of all fasteners', category: 'Action', shortcut: 'B', run: () => toggleFasteners() },
  { id: 'act:changes', title: state.highlightChanged ? 'Changes: Disable Highlight Changed' : 'Changes: Highlight Changed Parts', subtitle: 'Highlight modified parts and ghost unchanged', category: 'Action', shortcut: 'C', run: () => toggleHighlightChanged() },
  { id: 'act:before-ghost', title: state.showBeforeGhost ? 'Before Ghost: Hide Git HEAD Ghost' : 'Before Ghost: Show Previous / Git HEAD Ghost', subtitle: 'Overlay previous or Git HEAD geometry', category: 'Action', shortcut: 'D', run: () => toggleBeforeGhost() },
  { id: 'act:focus-changed', title: 'Changes: Focus Changed Parts', subtitle: 'Select and zoom to all modified parts', category: 'Action', run: () => focusChangedParts() },
  { id: 'act:mark-baseline', title: 'Changes: Mark Session Baseline', subtitle: 'Reset live session diff markers & deltas', category: 'Action', run: () => markBaseline() },

  // Visibility & selection
  { id: 'act:show-all', title: 'Show All Parts', subtitle: 'Restore visibility and clear ghosting on all parts', category: 'Action', shortcut: 'A', run: () => showAllParts() },
  { id: 'act:isolate', title: 'Isolate Selected', subtitle: 'Hide all parts except current selection', category: 'Action', shortcut: 'I', run: () => isolateSelected() },
  { id: 'act:hide', title: 'Hide Selected', subtitle: 'Hide currently selected part(s)', category: 'Action', shortcut: 'H', run: () => hideSelected() },
  { id: 'act:ghost', title: 'Toggle Ghost Selected', subtitle: 'Make selected part(s) translucent', category: 'Action', shortcut: 'G', run: () => ghostSelected() },
  { id: 'act:focus-sel', title: 'Focus Selected', subtitle: 'Zoom camera to selected part(s)', category: 'Action', shortcut: 'F', run: () => { if (state.selectedIds.size > 0) focusPartIds(Array.from(state.selectedIds)); else fitCamera('fit', true); } },

  // Explode modes
  { id: 'act:explode:group', title: 'Explode Mode: By Group', subtitle: 'Keep subassemblies intact while separating groups', category: 'Action', run: () => explodeCtrl.setMode(EXPLODE_MODES.GROUP, { notify: true }) },
  { id: 'act:explode:fastener', title: 'Explode Mode: Fastener Pull-Out', subtitle: 'Pull screws & nuts out along insertion axes', category: 'Action', run: () => explodeCtrl.setMode(EXPLODE_MODES.FASTENER, { notify: true }) },
  { id: 'act:explode:radial', title: 'Explode Mode: Radial', subtitle: 'Explode every part radially from center', category: 'Action', run: () => explodeCtrl.setMode(EXPLODE_MODES.RADIAL, { notify: true }) },
  { id: 'act:explode:reset', title: 'Explode: Reset (0%)', subtitle: 'Return all exploded parts to assembled position', category: 'Action', run: () => explodeCtrl.setFactor(0) },

  // Export & Snapshot
  { id: 'act:export:stl', title: 'Export Selected as .STL', subtitle: 'Download selected part(s) as binary STL', category: 'Action', shortcut: 'E', run: () => exportSelectedMesh('stl') },
  { id: 'act:export:3mf', title: 'Export Selected as .3MF', subtitle: 'Download slicer-ready 3MF flat on Z=0', category: 'Action', run: () => exportSelectedMesh('3mf') },
  { id: 'act:snapshot', title: 'Save Viewport PNG Snapshot', subtitle: 'Export studio-lit PNG over active theme backdrop', category: 'Action', run: () => downloadSnapshot() },

  // Bookmarks / Views
  { id: 'act:view:save', title: 'Views: Save Current View', subtitle: 'Save camera, section, visibility, and pose as bookmark', category: 'Action', run: () => bookmarks.saveCurrent() },
  { id: 'act:view:copy-link', title: 'Views: Copy Shareable View Link', subtitle: 'Copy URL with #view= state hash', category: 'Action', run: () => bookmarks.copyCurrentLink() },

  // Theme, panels, tabs, workspace
  { id: 'act:theme', title: `Theme: Switch to ${state.theme === 'dark' ? 'Light' : 'Dark'} Mode`, subtitle: 'Toggle editorial paper light / charcoal dark mode', category: 'Action', run: () => toggleTheme() },
  { id: 'act:panel:left', title: 'Toggle Left Panel', subtitle: 'Collapse or expand Parts / BOM / Verify sidebar', category: 'Action', shortcut: '[', run: () => toggleLeftPanel() },
  { id: 'act:panel:right', title: 'Toggle Right Panel', subtitle: 'Collapse or expand Inspector / Section / Pose sidebar', category: 'Action', shortcut: ']', run: () => toggleRightPanel() },
  { id: 'act:tab:parts', title: 'Tab: Parts Tree', subtitle: 'Switch left sidebar to Parts', category: 'Action', run: () => switchLeftTab('parts') },
  { id: 'act:tab:bom', title: 'Tab: BOM (Non-printed Parts)', subtitle: 'Switch left sidebar to Bill of Materials', category: 'Action', run: () => switchLeftTab('bom') },
  { id: 'act:tab:verify', title: 'Tab: Verification Inspector', subtitle: 'Switch left sidebar to Verify diagnostics', category: 'Action', run: () => switchLeftTab('verify') },
  { id: 'act:tab:robot', title: 'Tab: Robotics Panel', subtitle: 'Switch left sidebar to Kinematics / Harness / ECAD / Gates / Queue', category: 'Action', run: () => switchLeftTab('robot') },
  { id: 'act:tab:changes', title: 'Tab: Activity & Git Changes', subtitle: 'Switch left sidebar to Activity', category: 'Action', run: () => switchLeftTab('changes') },
  { id: 'act:diff-heatmap', title: state.showDiffHeatmap ? 'Heatmap: Clear Deviation Heatmap' : 'Heatmap: Show Signed Mesh Deviation Heatmap', subtitle: 'Color vertices by signed mm deviation vs previous / Git HEAD', category: 'Action', run: () => toggleDiffHeatmap() },
  { id: 'act:tab:inspect', title: 'Tab: Part Inspector', subtitle: 'Switch right sidebar to Inspect', category: 'Action', run: () => switchRightTab('inspect') },
  { id: 'act:tab:requests', title: 'Tab: Change Requests', subtitle: 'Switch right sidebar to AI Change Requests', category: 'Action', run: () => switchRightTab('requests') },
  { id: 'act:open-path', title: 'Open Local CAD Folder or File…', subtitle: 'Open & watch any local mesh folder or STEP file', category: 'Action', run: () => openPathDialog() },
  { id: 'act:rescan', title: 'Rescan Workspace Models', subtitle: 'Refresh discovered models list', category: 'Action', run: () => loadModelsList(state.currentModelId) },
  { id: 'act:help', title: 'Keyboard Shortcuts Reference', subtitle: 'Show keyboard shortcuts help modal', category: 'Action', shortcut: '?', run: () => helpModal.classList.toggle('hidden') },

  // Quick-rebuild & build drawer actions
  ...buildBar.getPaletteActions(),

  // Printability inspector actions
  ...printabilityCtrl.getPaletteActions(),
]);

commandPalette.registerProvider('views', () => {
  return bookmarks.getBookmarks().map((bm) => ({
    id: `view:${bm.id}`,
    title: bm.name,
    subtitle: bm.slot ? `Saved view · Slot ${bm.slot}` : 'Saved view',
    category: 'View',
    shortcut: bm.slot ? String(bm.slot) : undefined,
    run: () => bookmarks.applyBookmark(bm, { animate: true }),
  }));
});

commandPalette.registerProvider('verify', () => {
  return verifyPanel.getFindings().map((f) => {
    const partsTitle = (f.parts || []).join(' × ') || verifyPanel.getKindLabel(f.kind);
    const subBits = [
      String(f.severity || '').toUpperCase(),
      verifyPanel.getKindLabel(f.kind),
      formatFindingValue(f),
      formatPose(f.pose),
    ].filter(Boolean);
    return {
      id: `verify:${f.id}`,
      title: partsTitle,
      subtitle: subBits.join(' · '),
      category: 'Verify',
      run: () => verifyPanel.activateFinding(f),
    };
  });
});

commandPalette.registerProvider('pose', () => {
  if (!viewerApi.hasKinematics()) return [];
  return posePanel.getPosePresets();
});

commandPalette.registerProvider('hardware', () => {
  return partIdentityCtrl ? partIdentityCtrl.getPaletteItems() : [];
});

viewerApi.onSelectionChanged(() => refreshFlat());
viewerApi.onPartsChanged(() => refreshFlat());
viewerApi.onModelLoaded(() => refreshFlat());
const showEarlierWork = mountEarlierWork(document.getElementById('earlier-work'), { showToast });
viewerApi.onModelLoaded(({ modelId, meta }) => showEarlierWork(meta ? { modelId, label: meta.label } : null));

// Boot!
syncThemeUI();
renderRequestsPanel();
const startup = new URLSearchParams(location.search);
if (startup.get('tab') === 'bom') document.querySelector('[data-left-tab="bom"]').click();
else if (startup.get('tab') === 'verify') document.querySelector('[data-left-tab="verify"]')?.click();
else if (startup.get('tab') === 'design') switchLeftTab('design');
else if (startup.get('tab') === 'pose') {
  const unsub = viewerApi.onModelLoaded(({ meta }) => {
    unsub();
    if (meta?.kinematics?.type === 'daedalus-r8') switchRightTab('pose');
  });
}
const firstLoad = loadModelsList(startup.get('model'));
if (history.state?.otherProject) {
  const { sketch } = history.state;
  history.replaceState(null, '');
  firstLoad.then(() => {
    showToast(`The server now shows another project, so this page was loaded again. ${sketch ? `Your open sketch "${sketch}" was kept with the earlier project.` : 'What you saved stays with the earlier project.'}`, { label: 'ok', onClick() {} });
    clearTimeout(toastTimer); // it stays until somebody has read it
  });
}
