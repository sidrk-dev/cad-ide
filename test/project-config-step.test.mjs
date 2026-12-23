import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_MATERIAL_DENSITIES,
  loadProjectConfig,
  resolveMaterialDensity,
  resolvePartMaterial,
} from '../lib/project-config.mjs';
import {
  computeStepCacheKey,
  convertStepWithOcp,
  detectStepBackend,
  readStepMeta,
} from '../lib/step-loader.mjs';

const MAKE_STEP = fileURLToPath(new URL('./fixtures/make_step.py', import.meta.url));

test('DEFAULT_MATERIAL_DENSITIES contains all required robotics materials', () => {
  const expected = {
    '6061-T6': 2.70,
    '7075-T6': 2.81,
    '5052-H32': 2.68,
    'MIC-6': 2.80,
    '4130': 7.85,
    '304SS': 8.00,
    'Ti-6Al-4V': 4.43,
    'CFRP': 1.55,
    'FR-4': 1.85,
    'Copper': 8.96,
    'Brass': 8.50,
    'POM': 1.41,
    'PC': 1.20,
    'PLA': 1.24,
    'PLA+': 1.24,
    'PETG': 1.27,
    'PET-CF': 1.35,
    'ABS': 1.04,
    'ASA': 1.07,
    'TPU': 1.21,
    'PA': 1.14,
    'PA-CF': 1.25,
  };
  for (const [mat, density] of Object.entries(expected)) {
    assert.equal(DEFAULT_MATERIAL_DENSITIES[mat], density, `mismatch for ${mat}`);
  }
});

test('resolveMaterialDensity handles case-insensitive names, aliases, and custom config overrides', () => {
  assert.equal(resolveMaterialDensity('6061-t6'), 2.70);
  assert.equal(resolveMaterialDensity('AL 6061'), 2.70);
  assert.equal(resolveMaterialDensity('Aluminum 6061-T6'), 2.70);
  assert.equal(resolveMaterialDensity('7075'), 2.81);
  assert.equal(resolveMaterialDensity('5052'), 2.68);
  assert.equal(resolveMaterialDensity('mic6'), 2.80);
  assert.equal(resolveMaterialDensity('steel'), 7.85);
  assert.equal(resolveMaterialDensity('chromoly'), 7.85);
  assert.equal(resolveMaterialDensity('stainless'), 8.00);
  assert.equal(resolveMaterialDensity('ss304'), 8.00);
  assert.equal(resolveMaterialDensity('ti64'), 4.43);
  assert.equal(resolveMaterialDensity('carbon fiber'), 1.55);
  assert.equal(resolveMaterialDensity('G10'), 1.85);
  assert.equal(resolveMaterialDensity('delrin'), 1.41);
  assert.equal(resolveMaterialDensity('polycarbonate'), 1.20);
  assert.equal(resolveMaterialDensity('PLA+'), 1.24);
  assert.equal(resolveMaterialDensity('pla-plus'), 1.24);
  assert.equal(resolveMaterialDensity('petcf'), 1.35);
  assert.equal(resolveMaterialDensity('nylon-cf'), 1.25);
  assert.equal(resolveMaterialDensity('pa12-cf'), 1.25);
  assert.equal(resolveMaterialDensity('nylon'), 1.14);
  assert.equal(resolveMaterialDensity('unobtanium'), null);
  assert.equal(resolveMaterialDensity(''), null);

  const customCfg = {
    materials: {
      densities: {
        '6061-T6': 2.72,
        'Inconel-718': 8.19,
      },
    },
  };
  assert.equal(resolveMaterialDensity('6061', customCfg), 2.72);
  assert.equal(resolveMaterialDensity('inconel 718', customCfg), 8.19);
});

test('loadProjectConfig returns Daedalus R8 defaults and enforces precedence + realpath containment', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'cad-ide-cfg-'));
  const outside = await mkdtemp(path.join(tmpdir(), 'cad-ide-out-'));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  });

  // Defaults with no config file present
  const defaults = loadProjectConfig(root);
  assert.equal(defaults.upAxis, 'z');
  assert.equal(defaults.configPath, null);
  assert.deepEqual(defaults.build.modes, ['mesh-only', 'parts', 'fast']);
  assert.equal(defaults.dfm.defaultProcess, 'fdm');
  assert.equal(defaults.dfm.cncToolRadiusMm, 1.5);
  assert.deepEqual(defaults.dfm.printerBedMm, [220, 220, 250]);
  assert.equal(defaults.discovery.stepBackend, 'auto');
  assert.equal(defaults.bom.file, 'BOM_hardware.csv');

  // Write root .cad-ide/project.json
  await mkdir(path.join(root, '.cad-ide'), { recursive: true });
  await writeFile(
    path.join(root, '.cad-ide', 'project.json'),
    JSON.stringify({
      name: 'RootProject',
      upAxis: 'Y',
      build: {
        command: 'python build.py',
        cwd: 'scripts',
        env: { FOO: 'bar', JOBS: 8 },
        allowSegfaultAfterMarker: true,
        expectedOutputs: ['out/mesh.stl'],
      },
      discovery: {
        modelDirs: ['mechanical'],
        stepBackend: 'ocp',
      },
      materials: {
        densities: { 'MyAlloy': 3.33 },
        overrides: [{ pattern: '^shaft_', material: '4130', process: 'cnc' }],
      },
      bom: { priority: ['v2'], v2File: 'bom_v2.json' },
      kinematics: { urdf: 'robot.urdf', studioRobot: 'studio.json', systemToml: 'system.toml' },
      harnesses: { file: 'harness.json' },
      ecad: { file: 'ecad.json' },
      dfm: { defaultProcess: 'cnc', cncToolRadiusMm: 2.0, printerBedMm: [250, 250, 250] },
      verify: { truthTable: 'truth.csv', gates: ['interference', 'clearance'] },
    }),
    'utf8',
  );

  const rootCfg = loadProjectConfig(root);
  assert.equal(rootCfg.name, 'RootProject');
  assert.equal(rootCfg.upAxis, 'y');
  assert.equal(rootCfg.build.command, 'python build.py');
  assert.equal(rootCfg.build.env.JOBS, '8');
  assert.equal(rootCfg.build.allowSegfaultAfterMarker, true);
  assert.equal(rootCfg.discovery.stepBackend, 'ocp');
  assert.equal(rootCfg.materials.densities.MyAlloy, 3.33);
  assert.equal(rootCfg.materials.densities['6061-T6'], 2.70);
  assert.equal(rootCfg.kinematics.urdf, 'robot.urdf');
  assert.equal(rootCfg.harnesses.file, 'harness.json');
  assert.equal(rootCfg.ecad.file, 'ecad.json');
  assert.equal(rootCfg.dfm.cncToolRadiusMm, 2.0);
  assert.deepEqual(rootCfg.verify.gates, ['interference', 'clearance']);

  // Parent cad-ide.json overrides root .cad-ide/project.json
  const parentDir = path.join(root, 'robot');
  const modelDir = path.join(parentDir, 'meshes');
  await mkdir(modelDir, { recursive: true });
  await writeFile(path.join(parentDir, 'cad-ide.json'), JSON.stringify({ name: 'ParentConfig' }), 'utf8');
  assert.equal(loadProjectConfig(root, modelDir).name, 'ParentConfig');

  // modelDir cad-ide.json overrides parent
  await writeFile(path.join(modelDir, 'cad-ide.json'), JSON.stringify({ name: 'ModelConfig' }), 'utf8');
  assert.equal(loadProjectConfig(root, modelDir).name, 'ModelConfig');

  // Outside modelDir is ignored (must fall back to root config)
  await writeFile(path.join(outside, 'cad-ide.json'), JSON.stringify({ name: 'EvilOutside' }), 'utf8');
  assert.equal(loadProjectConfig(root, outside).name, 'RootProject');

  // Symlink escape inside root pointing outside is rejected via realpath containment
  const escapeDir = path.join(root, 'escape_dir');
  try {
    await symlink(outside, escapeDir, 'dir');
    assert.equal(loadProjectConfig(root, escapeDir).name, 'RootProject');
  } catch (err) {
    // Windows without symlink privileges may throw EPERM; skip only symlink sub-check.
    if (err?.code !== 'EPERM' && err?.code !== 'EINVAL') throw err;
  }
});

test('resolvePartMaterial applies override > manifest > print > name heuristic > default', () => {
  const config = {
    materials: {
      densities: { ...DEFAULT_MATERIAL_DENSITIES, 'CustomFoam': 0.25 },
      overrides: [
        { pattern: '^custom_', material: 'CustomFoam', process: 'cnc' },
        { pattern: 'flex_boot', material: 'TPU', densityGCm3: 1.22, process: 'fdm' },
      ],
      defaultMaterial: 'PETG',
    },
    dfm: { defaultProcess: 'fdm' },
  };

  // Regex override wins over manifest & print
  assert.deepEqual(
    resolvePartMaterial('custom_bumper_6061', { material: 'PLA' }, { material: 'ABS' }, config),
    { material: 'CustomFoam', densityGCm3: 0.25, process: 'cnc' },
  );
  assert.deepEqual(
    resolvePartMaterial('flex_boot_left', null, null, config),
    { material: 'TPU', densityGCm3: 1.22, process: 'fdm' },
  );

  // Manifest wins over print & name
  assert.deepEqual(
    resolvePartMaterial('arm_link_6061', { material: '7075' }, { material: 'PLA' }, config),
    { material: '7075-T6', densityGCm3: 2.81, process: 'cnc' },
  );

  // Print metadata wins over name
  assert.deepEqual(
    resolvePartMaterial('bracket_6061', null, { material: 'PET-CF', plate: 'P1' }, config),
    { material: 'PET-CF', densityGCm3: 1.35, process: 'fdm' },
  );

  // Part-name heuristics
  assert.deepEqual(
    resolvePartMaterial('corner_bracket_6061_5_mm', null, null, null),
    { material: '6061-T6', densityGCm3: 2.70, process: 'cnc' },
  );
  assert.deepEqual(
    resolvePartMaterial('bush_sleeve_steel_12_8_x_5', null, null, null),
    { material: '4130', densityGCm3: 7.85, process: 'cnc' },
  );
  assert.deepEqual(
    resolvePartMaterial('cover_plate_5052_1_8_in', null, null, null),
    { material: '5052-H32', densityGCm3: 2.68, process: 'sheet' },
  );
  assert.deepEqual(
    resolvePartMaterial('foot_pad_tpu_2_mm', null, null, null),
    { material: 'TPU', densityGCm3: 1.21, process: 'fdm' },
  );
  assert.deepEqual(
    resolvePartMaterial('gear_pa-cf', null, null, null),
    { material: 'PA-CF', densityGCm3: 1.25, process: 'fdm' },
  );
  assert.deepEqual(
    resolvePartMaterial('spar_cfrp', null, null, null),
    { material: 'CFRP', densityGCm3: 1.55, process: 'waterjet' },
  );

  // Default fallback
  assert.deepEqual(
    resolvePartMaterial('mystery_part', null, null, config),
    { material: 'PETG', densityGCm3: 1.27, process: 'fdm' },
  );
});

test('detectStepBackend and readStepMeta handle valid and missing inputs', async (t) => {
  assert.equal(detectStepBackend({ discovery: { stepBackend: 'none' } }), 'none');
  const auto = detectStepBackend({ discovery: { stepBackend: 'auto' } });
  assert.ok(['ocp', 'drawexe', 'none'].includes(auto));

  const dir = await mkdtemp(path.join(tmpdir(), 'cad-ide-meta-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  assert.equal(readStepMeta(dir), null);
  await writeFile(path.join(dir, 'step_meta.json'), '{bad json', 'utf8');
  assert.equal(readStepMeta(dir), null);
  await writeFile(path.join(dir, 'step_meta.json'), JSON.stringify({ parts: [{ name: 'A' }] }), 'utf8');
  assert.deepEqual(readStepMeta(dir), { parts: [{ name: 'A' }] });
});

test('end-to-end OCP conversion extracts exact B-rep properties, cylinders, STL, and caches result', async (t) => {
  const backend = detectStepBackend({ discovery: { stepBackend: 'ocp' } });
  if (backend !== 'ocp') {
    t.skip(`OCP backend unavailable (${backend})`);
    return;
  }

  const outDir = await mkdtemp(path.join(tmpdir(), 'cad-ide-step-'));
  t.after(() => rm(outDir, { recursive: true, force: true }));
  execFileSync(process.env.CAD_IDE_PYTHON || 'python', [MAKE_STEP, outDir]);
  const spacerStep = path.join(outDir, 'spacer.step');

  const first = await convertStepWithOcp({
    stepPath: spacerStep,
    outDir,
    linearDeflection: 0.15,
    angularDeflection: 0.5,
  });
  assert.equal(first.ok, true);
  assert.equal(first.cached, false);
  assert.ok(first.meta.parts.length >= 1);

  const part = first.meta.parts[0];
  // Spacer sleeve: OD = 19 mm (r=9.5), ID = 15.2 mm (r=7.6), height = 4 mm.
  const expectedVol = Math.PI * (9.5 ** 2 - 7.6 ** 2) * 4;
  assert.ok(Math.abs(part.volumeMm3 - expectedVol) < 0.5, `volume ${part.volumeMm3} vs ${expectedVol}`);
  assert.ok(part.areaMm2 > 0);
  assert.equal(part.comMm.length, 3);
  [19, 19, 4].forEach((v, k) => assert.ok(Math.abs(part.bboxMm.size[k] - v) < 0.05, `bbox ${part.bboxMm.size}`));
  assert.ok(part.inertiaUnitDensity.ixx > 0);
  assert.ok(part.inertiaUnitDensity.iyy > 0);
  assert.ok(part.inertiaUnitDensity.izz > 0);
  assert.equal(typeof part.planarFaceCount, 'number');
  assert.ok(part.planarFaceCount >= 2);
  assert.equal(typeof part.watertight, 'boolean');
  assert.ok(part.watertight, 'expected watertight spacer solid');

  // Verify detected bore and outer cylinder
  const bore = part.cylinders.find((c) => c.isInternal);
  const outer = part.cylinders.find((c) => !c.isInternal);
  assert.ok(bore, 'expected at least one internal cylindrical bore');
  assert.ok(Math.abs(bore.diameterMm - 15.2) < 0.1, `bore diameter ${bore.diameterMm}`);
  assert.ok(Math.abs(bore.depthMm - 4.0) < 0.1, `bore depth ${bore.depthMm}`);
  assert.ok(outer, 'expected outer cylinder');
  assert.ok(Math.abs(outer.diameterMm - 19.0) < 0.1, `outer diameter ${outer.diameterMm}`);

  // Verify binary STL exists and is non-empty
  assert.ok(part.file);
  const stlStat = fs.statSync(path.join(outDir, part.file));
  assert.ok(stlStat.size > 84);

  // Verify readStepMeta returns stamped sha1[:12] cache key
  const key = await computeStepCacheKey(spacerStep);
  const loaded = readStepMeta(outDir);
  assert.equal(loaded.source.sha1, key.sha1);
  assert.equal(loaded.source.size, key.size);

  // Second conversion must hit cache
  const second = await convertStepWithOcp({
    stepPath: spacerStep,
    outDir,
    linearDeflection: 0.15,
    angularDeflection: 0.5,
  });
  assert.equal(second.ok, true);
  assert.equal(second.cached, true);
});
