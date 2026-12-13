import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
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
  explodeFactor: 0,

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

const controls = new OrbitControls(activeCamera, canvas);
controls.enableDamping = true;
controls.dampingFactor = 0.085;
controls.screenSpacePanning = true;
controls.minDistance = 2;
controls.maxDistance = 14000;
controls.addEventListener('start', () => { state.camAnim = null; });

const assemblyRoot = new THREE.Group();
scene.add(assemblyRoot);
const ghostRoot = new THREE.Group();
scene.add(ghostRoot);
const helperRoot = new THREE.Group();
scene.add(helperRoot);
const measureRoot = new THREE.Group();
scene.add(measureRoot);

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
    if (!raw.attributes.normal) raw.computeVertexNormals();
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

function addOrUpdatePartMesh(partMeta, geometry, isLiveUpdate = false) {
  let rec = state.parts.get(partMeta.id);

  if (rec) {
    if (isLiveUpdate && rec.mesh.geometry) {
      if (rec.prevGeometry) rec.prevGeometry.dispose();
      rec.prevGeometry = rec.mesh.geometry;
      rec.prevSource = 'live';
    } else if (rec.mesh.geometry) {
      rec.mesh.geometry.dispose();
    }
    rec.meta = { ...rec.meta, ...partMeta };
    rec.mesh.geometry = geometry;
    rec.bbox = geometry.boundingBox ? geometry.boundingBox.clone() : new THREE.Box3().setFromObject(rec.mesh);
    rec.center = rec.bbox.getCenter(new THREE.Vector3());
    rec.size = rec.bbox.getSize(new THREE.Vector3());

    if (rec.edges) {
      rec.mesh.remove(rec.edges);
      rec.edges.geometry.dispose();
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
  assemblyRoot.add(mesh);

  const bbox = geometry.boundingBox ? geometry.boundingBox.clone() : new THREE.Box3().setFromObject(mesh);
  const center = bbox.getCenter(new THREE.Vector3());
  const size = bbox.getSize(new THREE.Vector3());

  rec = {
    id: partMeta.id,
    meta: partMeta,
    mesh,
    material,
    baseColor: new THREE.Color(partMeta.color || '#8aa2b8'),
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
  assemblyRoot.remove(rec.mesh);
  rec.mesh.geometry?.dispose();
  rec.material?.dispose();
  if (rec.edges) {
    rec.edges.geometry?.dispose();
    rec.edges.material?.dispose();
  }
  if (rec.prevGeometry) rec.prevGeometry.dispose();
  if (rec.gitHeadGeometry) rec.gitHeadGeometry.dispose();
  if (rec.ghostMesh) {
    ghostRoot.remove(rec.ghostMesh);
    rec.ghostMesh.material?.dispose();
  }
  state.parts.delete(partId);
  state.selectedIds.delete(partId);
  state.liveModifiedIds.delete(partId);
  state.liveAddedIds.delete(partId);
}

function clearScene() {
  for (const id of Array.from(state.parts.keys())) removePartRecord(id);
  state.partOrder = [];
  state.groups = [];
  state.selectedIds.clear();
  state.hoveredId = null;
  state.lastClickPoint = null;
  state.lastClickPartId = null;
  state.liveModifiedIds.clear();
  state.liveAddedIds.clear();
  state.activityLog = [];
  clearMeasurements();
  clickPin.visible = false;
  selectionBoxHelper.visible = false;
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
  if (rec.ghostMesh) rec.ghostMesh.visible = effVis && state.showBeforeGhost;

  mat.color.copy(rec.baseColor);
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

  if (isSel) {
    mat.color.lerp(new THREE.Color(pal.selectColor), 0.42);
    mat.emissive.set(pal.selectEmissive);
    mat.emissiveIntensity = 0.40;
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
}

function updateSelectionBox() {
  if (state.selectedIds.size === 0) {
    selectionBoxHelper.visible = false;
    return;
  }
  const box = new THREE.Box3();
  let any = false;
  for (const id of state.selectedIds) {
    const rec = state.parts.get(id);
    if (!rec || !isPartEffectivelyVisible(rec)) continue;
    const b = rec.bbox.clone();
    b.translate(rec.mesh.position);
    box.union(b);
    any = true;
  }
  selectionBoxHelper.visible = any;
  if (any) selectionBoxHelper.box.copy(box);
}

function applyExplodeForPart(rec) {
  if (state.explodeFactor <= 0.001) {
    rec.mesh.position.set(0, 0, 0);
  } else {
    const dir = rec.center.clone().sub(state.center);
    rec.mesh.position.copy(dir.multiplyScalar(state.explodeFactor * 0.9));
  }
  if (rec.ghostMesh) rec.ghostMesh.position.copy(rec.mesh.position);
}

function applyExplodeAll() {
  for (const rec of state.parts.values()) applyExplodeForPart(rec);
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
    try {
      const url = `/api/git-head-mesh?model=${encodeURIComponent(state.currentModelId)}&file=${encodeURIComponent(rec.meta.file)}`;
      const loaded = await fetchGeometry(url, rec.meta.format);
      if (loaded && !loaded.multiMeshes) {
        rec.gitHeadGeometry = loaded;
        ghostGeo = loaded;
      }
    } catch {}
  }

  if (!ghostGeo) {
    if (rec.ghostMesh) rec.ghostMesh.visible = false;
    return;
  }

  if (!rec.ghostMesh) {
    rec.ghostMesh = new THREE.Mesh(ghostGeo, createGhostMaterial());
    rec.ghostMesh.raycast = () => {};
    ghostRoot.add(rec.ghostMesh);
  } else if (rec.ghostMesh.geometry !== ghostGeo) {
    rec.ghostMesh.geometry = ghostGeo;
  }
  rec.ghostMesh.position.copy(rec.mesh.position);
  rec.ghostMesh.material.clippingPlanes = getActiveClipPlanes();
  rec.ghostMesh.visible = isPartEffectivelyVisible(rec);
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

async function loadModelsList(selectAfter = null) {
  try {
    const resp = await fetch('/api/models', { cache: 'no-store' });
    const data = await resp.json();
    state.models = data.models || [];
  } catch {
    state.models = [];
  }

  const sel = document.getElementById('model-select');
  sel.innerHTML = '';

  if (state.models.length === 0) {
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

async function loadModel(modelId) {
  disconnectSSE();
  clearScene();
  state.currentModelId = modelId;
  emptyWorkspaceEl.classList.add('hidden');

  setLoadProgress(0, 100, 'scanning cad model…');
  const resp = await fetch(`/api/model?id=${encodeURIComponent(modelId)}`, { cache: 'no-store' });
  if (!resp.ok) {
    const err = await resp.json().catch(() => ({ error: 'Failed to load model' }));
    setLoadProgress(1, 1);
    showToast(`error: ${err.error || resp.statusText}`);
    return;
  }
  const meta = await resp.json();
  state.currentModelMeta = meta;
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
    const slice = partsList.slice(i, i + BATCH);
    await Promise.all(slice.map(async (p) => {
      try {
        const url = `/api/mesh?model=${encodeURIComponent(modelId)}&file=${encodeURIComponent(p.file)}&v=${p.hash}`;
        const res = await fetchGeometry(url, p.format);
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
        loaded++;
        setLoadProgress(loaded, total);
      }
    }));
  }

  state.partOrder = Array.from(state.parts.keys());

  recomputeBounds(true);
  rebuildGrid();
  fitCamera('iso', false);
  renderPartsTree();
  renderChangesPanel();
  updateChangedBadges();
  renderInspector();
  connectSSE(modelId);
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

  es.addEventListener('connected', () => {
    livePill.className = 'live-pill connected';
    liveText.textContent = 'live';
  });

  es.addEventListener('parts_changed', async (ev) => {
    let payload;
    try { payload = JSON.parse(ev.data); } catch { return; }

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
        rec.meta = { ...rec.meta, ...m };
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

    if (payload.groups) state.groups = payload.groups;
    state.partOrder = Array.from(state.parts.keys());

    if (updatedIds.length > 0 || removed.length > 0) {
      state.lastUpdatedIds = updatedIds;
      recomputeBounds(false);
      state.activityLog.unshift({
        time: new Date(payload.timestamp || Date.now()),
        added: added.map(p => ({ id: p.id, name: p.name })),
        modified: modified.map(p => ({ id: p.id, name: p.name })),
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
    renderPartsTree();
    renderChangesPanel();
    updateChangedBadges();
    renderInspector();
  });

  es.onerror = () => {
    livePill.className = 'live-pill error';
    liveText.textContent = 'reconnecting';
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
    controls.update();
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
  controls.update();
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
  if (preset === 'fit') {
    const dir = activeCamera.position.clone().sub(controls.target).normalize();
    const sphere = new THREE.Sphere();
    state.bounds.getBoundingSphere(sphere);
    const r = Math.max(sphere.radius, 8);
    const dist = (r / Math.sin(THREE.MathUtils.degToRad(perspCamera.fov) / 2)) * 1.12;
    const toPos = state.center.clone().addScaledVector(dir, dist);
    animateCameraTo(toPos, state.center, r * 1.2, animate);
    return;
  }
  fitBox(state.bounds, preset, animate);
}

function focusPartIds(ids) {
  const box = new THREE.Box3();
  let any = false;
  for (const id of ids) {
    const rec = state.parts.get(id);
    if (!rec) continue;
    const b = rec.bbox.clone();
    b.translate(rec.mesh.position);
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

  const active = getActiveClipPlanes();
  for (const rec of state.parts.values()) {
    rec.material.clippingPlanes = active;
    if (rec.edges) rec.edges.material.clippingPlanes = active;
    if (rec.ghostMesh) rec.ghostMesh.material.clippingPlanes = active;
  }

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
      return { partId: hit.object.userData.partId, point: hit.point.clone(), distance: hit.distance };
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
    return;
  }
  const hit = pickAtClient(e.clientX, e.clientY);
  const nextHover = hit ? hit.partId : null;
  if (nextHover !== state.hoveredId) {
    const prev = state.hoveredId ? state.parts.get(state.hoveredId) : null;
    state.hoveredId = nextHover;
    if (prev) applyPartVisual(prev);
    const curr = nextHover ? state.parts.get(nextHover) : null;
    if (curr) applyPartVisual(curr);
  }
  updateHoverPill(nextHover);
});

canvas.addEventListener('pointerleave', () => {
  if (state.hoveredId) {
    const prev = state.parts.get(state.hoveredId);
    state.hoveredId = null;
    if (prev) applyPartVisual(prev);
  }
  updateHoverPill(null);
});

canvas.addEventListener('pointerup', (e) => {
  if (e.button !== 0 || !downPos) return;
  const dist = Math.hypot(e.clientX - downPos.x, e.clientY - downPos.y);
  downPos = null;
  if (dist > 5) return;

  const hit = pickAtClient(e.clientX, e.clientY);
  if (state.measureMode) {
    if (hit) addMeasurePoint(hit.point, state.parts.get(hit.partId)?.meta.name || 'Point');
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
  if (state.measureMode) return;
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
function setMeasureMode(on) {
  state.measureMode = on;
  document.getElementById('btn-tool-measure').classList.toggle('active', on);
  document.getElementById('measure-hud').classList.toggle('hidden', !on);
  canvas.style.cursor = on ? 'crosshair' : 'default';
  if (!on) clearMeasurements();
}

function clearMeasurements() {
  state.measurePoints = [];
  while (measureRoot.children.length > 0) {
    const c = measureRoot.children.pop();
    c.geometry?.dispose();
    c.material?.dispose();
  }
  document.getElementById('measure-readout').textContent = 'Click first point on any part…';
  document.getElementById('btn-measure-copy').classList.add('hidden');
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
  const emptyEl = document.getElementById('inspect-empty');
  const contentEl = document.getElementById('inspect-content');

  if (state.selectedIds.size === 0) {
    emptyEl.classList.remove('hidden');
    contentEl.classList.add('hidden');
    return;
  }

  emptyEl.classList.add('hidden');
  contentEl.classList.remove('hidden');

  const ids = Array.from(state.selectedIds);
  const primary = state.parts.get(ids[ids.length - 1]);
  if (!primary) return;

  document.getElementById('insp-swatch').style.background = primary.meta.color || '#8aa2b8';
  document.getElementById('insp-name').textContent = primary.meta.name;

  const subBits = [primary.meta.group];
  if (primary.meta.printable) subBits.push('Printable STL');
  if (isPartFastener(primary)) subBits.push('Fastener');
  if (state.liveModifiedIds.has(primary.id)) subBits.push('Updated Live');
  else if (primary.meta.gitStatus && primary.meta.gitStatus !== 'clean') subBits.push(`Git ${primary.meta.gitStatus}`);
  document.getElementById('insp-sub').textContent = subBits.join(' · ');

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
  showToast(`added to requests (${state.requests.length} total)`);
}

function buildPromptText() {
  if (state.requests.length === 0) {
    return 'Select parts and add notes in the Inspect tab to build a copyable change request.';
  }
  const modelLabel = state.currentModelMeta?.label || 'current model';
  const lines = [`CAD Change Request (model: \`${modelLabel}\`):`];
  for (const r of state.requests) {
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
      card.querySelector('.req-meta').textContent = [r.group, r.source, r.point, r.sectionText].filter(Boolean).join(' · ');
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
document.querySelectorAll('[data-left-tab]').forEach(btn => {
  btn.addEventListener('click', () => {
    const tab = btn.dataset.leftTab;
    document.querySelectorAll('[data-left-tab]').forEach(b => b.classList.toggle('active', b === btn));
    document.getElementById('left-tab-parts').classList.toggle('active', tab === 'parts');
    document.getElementById('left-tab-changes').classList.toggle('active', tab === 'changes');
  });
});

function switchRightTab(tab) {
  document.querySelectorAll('[data-right-tab]').forEach(b => b.classList.toggle('active', b.dataset.rightTab === tab));
  ['inspect', 'section', 'requests'].forEach(t => {
    document.getElementById(`right-tab-${t}`).classList.toggle('active', t === tab);
  });
  document.getElementById('right-panel').classList.remove('collapsed');
  resizeViewport();
}
document.querySelectorAll('[data-right-tab]').forEach(btn => {
  btn.addEventListener('click', () => switchRightTab(btn.dataset.rightTab));
});

document.getElementById('btn-toggle-left').addEventListener('click', () => {
  document.getElementById('left-panel').classList.toggle('collapsed');
  resizeViewport();
});
document.getElementById('btn-toggle-right').addEventListener('click', () => {
  document.getElementById('right-panel').classList.toggle('collapsed');
  resizeViewport();
});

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
    const resp = await fetch('/api/models/open', {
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
document.querySelectorAll('#render-mode-group .seg-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    state.renderMode = btn.dataset.mode;
    document.querySelectorAll('#render-mode-group .seg-btn').forEach(b => b.classList.toggle('active', b === btn));
    if (state.renderMode === 'edges') {
      for (const rec of state.parts.values()) attachEdges(rec);
    }
    applyAllVisuals();
  });
});

// Toolbar tools
document.getElementById('btn-tool-section').addEventListener('click', () => {
  switchRightTab('section');
  if (!state.section.x.enabled && !state.section.y.enabled && !state.section.z.enabled) {
    state.section.x.enabled = true;
    state.section.x.value = Math.round(state.center.x * 2) / 2;
    syncSectionUI();
    updateClippingPlanes();
  }
});
document.getElementById('btn-tool-measure').addEventListener('click', () => setMeasureMode(!state.measureMode));
document.getElementById('btn-measure-clear').addEventListener('click', clearMeasurements);
document.getElementById('btn-measure-exit').addEventListener('click', () => setMeasureMode(false));
document.getElementById('btn-measure-copy').addEventListener('click', () => {
  copyText(document.getElementById('measure-readout').textContent, 'measurement copied');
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
document.getElementById('explode-slider').addEventListener('input', (e) => {
  const v = Number(e.target.value);
  state.explodeFactor = v / 100;
  document.getElementById('explode-val').textContent = `${v}%`;
  applyExplodeAll();
});

document.getElementById('btn-mark-baseline').addEventListener('click', () => {
  state.liveModifiedIds.clear();
  state.liveAddedIds.clear();
  state.activityLog = [];
  for (const rec of state.parts.values()) {
    if (rec.prevGeometry) { rec.prevGeometry.dispose(); rec.prevGeometry = null; }
  }
  applyAllVisuals();
  renderPartsTree();
  renderChangesPanel();
  updateChangedBadges();
  showToast('session diff baseline reset');
});
document.getElementById('btn-focus-changed').addEventListener('click', () => {
  const ids = Array.from(state.parts.values()).filter(isPartChanged).map(r => r.id);
  if (ids.length === 0) { showToast('no changed parts to focus'); return; }
  state.selectedIds = new Set(ids);
  applyAllVisuals();
  focusPartIds(ids);
  renderPartsTree();
  renderInspector();
});

// Inspector actions
document.getElementById('btn-copy-name').addEventListener('click', () => {
  const names = Array.from(state.selectedIds).map(id => state.parts.get(id)?.meta.name).filter(Boolean);
  if (names.length) copyText(names.join(', '), `copied: ${names.join(', ')}`);
});
document.getElementById('btn-copy-ref').addEventListener('click', () => {
  const refs = Array.from(state.selectedIds).map(id => state.parts.get(id)).filter(Boolean).map(r => formatPartRef(r, true));
  if (refs.length) copyText(refs.join('\n'), 'copied full part reference');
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
function snapSectionToSelected() {
  if (state.selectedIds.size === 0) return;
  const box = new THREE.Box3();
  for (const id of state.selectedIds) {
    const rec = state.parts.get(id);
    if (rec) box.union(rec.bbox);
  }
  const c = box.getCenter(new THREE.Vector3());
  state.section.x.value = Math.round(c.x * 2) / 2;
  state.section.y.value = Math.round(c.y * 2) / 2;
  state.section.z.value = Math.round(c.z * 2) / 2;
  if (!state.section.x.enabled && !state.section.y.enabled && !state.section.z.enabled) {
    state.section.x.enabled = true;
  }
  syncSectionUI();
  updateClippingPlanes();
}

function clearAllSections() {
  for (const axis of ['x', 'y', 'z']) state.section[axis].enabled = false;
  syncSectionUI();
  updateClippingPlanes();
}

document.getElementById('btn-section-snap-sel').addEventListener('click', snapSectionToSelected);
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

  disconnectSSE();
  clearScene();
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
  state.partOrder = Array.from(state.parts.keys());
  recomputeBounds(true);
  rebuildGrid();
  fitCamera('iso', false);
  renderPartsTree();
  renderChangesPanel();
  updateChangedBadges();
  renderInspector();
});

// ============================================================================
// Keyboard Shortcuts
// ============================================================================
window.addEventListener('keydown', (e) => {
  const tag = document.activeElement?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
    if (e.key === 'Escape') document.activeElement.blur();
    return;
  }
  if (e.key === '/') { e.preventDefault(); searchInput.focus(); return; }
  if (e.key === '?') { helpModal.classList.toggle('hidden'); return; }
  if (e.key === '[') { document.getElementById('left-panel').classList.toggle('collapsed'); resizeViewport(); return; }
  if (e.key === ']') { document.getElementById('right-panel').classList.toggle('collapsed'); resizeViewport(); return; }
  if (e.key === 'Escape') {
    if (!helpModal.classList.contains('hidden')) closeHelpModal();
    else if (!openModal.classList.contains('hidden')) closeOpenModal();
    else if (state.measureMode) setMeasureMode(false);
    else {
      state.selectedIds.clear();
      clickPin.visible = false;
      applyAllVisuals();
      renderPartsTree();
      renderInspector();
    }
    return;
  }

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
  state.triadHover = h ? h.key : null;
  triadCanvas.style.cursor = h ? 'pointer' : 'default';
});
triadCanvas.addEventListener('pointerleave', () => { state.triadHover = null; });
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
}

const ro = new ResizeObserver(resizeViewport);
ro.observe(viewportWrap);
resizeViewport();

function animate() {
  requestAnimationFrame(animate);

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
  }

  controls.update();

  const now = performance.now();
  for (const rec of state.parts.values()) {
    if (rec.flashUntil > 0) {
      if (rec.flashUntil <= now) {
        rec.flashUntil = 0;
        applyPartVisual(rec);
      } else {
        applyPartVisual(rec);
      }
    }
  }

  renderer.render(scene, activeCamera);
  drawTriad();
}
animate();

// Boot!
syncThemeUI();
renderRequestsPanel();
loadModelsList();
