// "Blockville": an original toy-town set built in the CAD IDE scene around the real R8 arm.
// Everything here is page-side JS (stringified) driven by the reel engine via setupJs / world().
export const TABLE_H = 560;

function pageSetup(TABLE_H) {
  const { THREE, scene, renderer, keyLight, getGrid } = window.cadIde.internals;
  if (window.__town) return true;
  const g = getGrid(); if (g) g.visible = false;
  const box = new THREE.Box3();
  for (const p of window.cadIde.getParts()) if (p.mesh.visible) box.expandByObject(p.mesh);
  const armFloor = box.min.z, GZ = armFloor - TABLE_H;          // town ground sits a table-height below the arm
  const root = new THREE.Group(); root.name = '__town'; scene.add(root);
  const mats = {};
  const mat = (c, o = {}) => (mats[c + JSON.stringify(o)] ||= new THREE.MeshStandardMaterial({ color: c, roughness: 0.82, metalness: 0, ...o }));
  const add = (geo, color, x, y, z, parent = root, o = {}) => { const m = new THREE.Mesh(geo, mat(color, o)); m.position.set(x, y, z); m.castShadow = m.receiveShadow = true; parent.add(m); return m; };
  const B = (w, d, h) => new THREE.BoxGeometry(w, d, h);
  // sky
  const sky = document.createElement('canvas'); sky.width = 4; sky.height = 512; const sg = sky.getContext('2d');
  const grad = sg.createLinearGradient(0, 0, 0, 512); grad.addColorStop(0, '#2a2f6e'); grad.addColorStop(0.45, '#7b5ea7'); grad.addColorStop(0.75, '#ff9a6b'); grad.addColorStop(1, '#ffd29a');
  sg.fillStyle = grad; sg.fillRect(0, 0, 4, 512); const skyTex = new THREE.CanvasTexture(sky); skyTex.colorSpace = THREE.SRGBColorSpace;
  scene.background = skyTex;
  // ground: grass tiles + road + plaza
  add(B(60000, 60000, 40), '#7ccf5b', 0, 0, GZ - 20);
  add(B(2400, 60000, 20), '#5b6270', 2300, 0, GZ + 6);
  for (let y = -30000; y < 30000; y += 1800) add(B(160, 900, 6), '#fff6c9', 2300, y, GZ + 19);
  add(B(3800, 7000, 24), '#e9dcc6', -800, 0, GZ + 8);
  for (let i = -2; i <= 1; i++) for (let j = -3; j <= 3; j++) if ((i + j) % 2 === 0) add(B(980, 980, 4), '#dfcfb4', -800 + i * 1000 + 500, j * 1000, GZ + 22);
  add(B(5200, 9000, 24), '#f1e4cf', 6300, 0, GZ + 8);
  // the arm's table
  add(B(1300, 1300, TABLE_H - 60), '#c98b52', 0, 0, GZ + (TABLE_H - 60) / 2);
  add(B(1420, 1420, 60), '#a86d3a', 0, 0, armFloor - 30);
  // houses
  const house = (x, y, w, d, h, wall, roof, rot = 0) => {
    const gp = new THREE.Group(); gp.position.set(x, y, GZ); gp.rotation.z = rot; root.add(gp);
    add(B(w, d, h), wall, 0, 0, h / 2, gp);
    const r = new THREE.Mesh(new THREE.ConeGeometry(Math.hypot(w, d) / 2 * 1.08, h * 0.55, 4), mat(roof)); r.rotation.x = Math.PI / 2; r.rotation.y = Math.PI / 4;
    r.position.set(0, 0, h + h * 0.275); r.castShadow = r.receiveShadow = true; gp.add(r);
    add(B(w * 0.22, 40, h * 0.45), '#6b4226', 0, -d / 2 - 10, h * 0.225, gp);
    for (const sx of [-0.3, 0.3]) add(B(w * 0.18, 40, w * 0.18), '#bfe9ff', sx * w, -d / 2 - 10, h * 0.66, gp, { roughness: 0.2 });
    add(B(w * 0.12, w * 0.12, h * 0.4), '#8c4a3a', w * 0.28, d * 0.15, h * 1.15, gp);
  };
  house(7600, 0, 3400, 3000, 3000, '#ffd35c', '#e5484d', -Math.PI / 2);   // the party house
  house(7400, 5200, 2800, 2600, 2800, '#8fd0ff', '#3b5bdb', -Math.PI / 2);
  house(7200, -5000, 2600, 2600, 2400, '#ffb3c7', '#6741d9', -Math.PI / 2);
  house(12500, 2600, 3000, 3000, 3200, '#c3f0c8', '#e8892f', -Math.PI / 2);
  house(12800, -2800, 3000, 2800, 2800, '#ffe8a3', '#12b3a0', -Math.PI / 2);
  house(-1500, 9000, 3400, 2800, 3200, '#f1f3f5', '#3b82e6', 0);
  house(-1800, -9200, 3000, 2600, 2600, '#ffd8a8', '#2b8a3e', Math.PI);
  // trees + lamps
  const tree = (x, y, s = 1) => { add(new THREE.CylinderGeometry(110 * s, 140 * s, 900 * s, 8).rotateX(Math.PI / 2), '#8a5a35', x, y, GZ + 450 * s);
    add(B(900 * s, 900 * s, 900 * s), '#3fae4a', x, y, GZ + 1250 * s); add(B(600 * s, 600 * s, 600 * s), '#5cc95f', x + 120 * s, y - 80 * s, GZ + 1850 * s); };
  for (const [x, y, s] of [[4600, 3300, 1], [4700, -3300, 1.1], [10000, 7600, 1.3], [10200, -7400, 1.2], [3000, 7600, 1.2], [2800, -7400, 1.1], [15500, 0, 1.6], [-2600, 5200, 1], [-2600, -5600, 1.2], [-6000, 9000, 1.4], [-6500, -8800, 1.3]]) tree(x, y, s);
  const lamp = (x, y) => { add(new THREE.CylinderGeometry(40, 50, 2400, 8).rotateX(Math.PI / 2), '#343a40', x, y, GZ + 1200); add(B(260, 260, 260), '#fff3bf', x, y, GZ + 2480, root, { emissive: '#ffe066', emissiveIntensity: 0.5 }); };
  lamp(1000, 3200); lamp(1000, -3200); lamp(3600, 3000); lamp(3600, -3000);
  // clouds
  const clouds = new THREE.Group(); root.add(clouds);
  for (const [x, y, z, s] of [[-9000, 14000, 9000, 1.4], [4000, 16000, 10500, 1.8], [12000, 12000, 8000, 1.2], [-3000, 20000, 12000, 2], [-15000, 6000, 10000, 1.3]]) {
    for (const [dx, dy, dz, w] of [[0, 0, 0, 1600], [1100, 200, -150, 1200], [-1000, -100, -200, 1100], [300, 100, 500, 1000]]) add(B(w * s, w * s * 0.8, w * s * 0.6), '#ffffff', x + dx * s, y + dy * s, z + dz * s, clouds, { emissive: '#ffffff', emissiveIntensity: 0.25 });
  }
  // --- characters: original chunky "Blockies"
  const face = (skin, mood = 'happy') => {
    const cv = document.createElement('canvas'); cv.width = cv.height = 256; const c2 = cv.getContext('2d');
    c2.fillStyle = skin; c2.fillRect(0, 0, 256, 256); c2.fillStyle = '#15191f';
    const eye = (x) => { c2.beginPath(); c2.ellipse(x, 104, 16, mood === 'shock' ? 26 : 22, 0, 0, Math.PI * 2); c2.fill(); c2.fillStyle = '#fff'; c2.beginPath(); c2.arc(x + 5, 96, 6, 0, Math.PI * 2); c2.fill(); c2.fillStyle = '#15191f'; };
    eye(84); eye(172);
    c2.lineWidth = 12; c2.lineCap = 'round'; c2.strokeStyle = '#15191f'; c2.beginPath();
    if (mood === 'shock') { c2.ellipse(128, 178, 22, 28, 0, 0, Math.PI * 2); c2.fill(); }
    else if (mood === 'hmm') { c2.moveTo(96, 182); c2.lineTo(164, 172); c2.stroke(); }
    else { c2.arc(128, 150, 48, 0.2 * Math.PI, 0.8 * Math.PI); c2.stroke(); }
    c2.fillStyle = 'rgba(255,120,120,.35)'; c2.beginPath(); c2.arc(58, 156, 20, 0, 7); c2.arc(198, 156, 20, 0, 7); c2.fill();
    const t = new THREE.CanvasTexture(cv); t.colorSpace = THREE.SRGBColorSpace; return t;
  };
  const chars = {};
  const makeChar = (name, { skin = '#f3c89a', shirt = '#3b82e6', pants = '#343a40', hat = null, prop = null } = {}) => {
    const outer = new THREE.Group(); root.add(outer); const gp = new THREE.Group(); gp.scale.setScalar(0.62); outer.add(gp);
    const S = 1; // character height ≈ 1700 mm
    const legs = [], arms = [];
    for (const sx of [-1, 1]) {
      const hip = new THREE.Group(); hip.position.set(sx * 120, 0, 760); gp.add(hip);
      add(B(210, 230, 760), pants, 0, 0, -380, hip); add(B(220, 280, 90), '#212529', 0, -25, -715, hip); legs.push(hip);
    }
    add(B(500, 280, 560), shirt, 0, 0, 1040, gp);
    for (const sx of [-1, 1]) {
      const sh = new THREE.Group(); sh.position.set(sx * 330, 0, 1280); gp.add(sh);
      add(B(160, 180, 560), shirt, 0, 0, -250, sh); add(B(150, 170, 150), skin, 0, 0, -585, sh); arms.push(sh);
    }
    const headMats = [mat(skin), mat(skin), mat(skin), mat(skin), mat(skin), mat(skin)];
    const faces = { happy: face(skin, 'happy'), shock: face(skin, 'shock'), hmm: face(skin, 'hmm') };
    const fm = new THREE.MeshStandardMaterial({ map: faces.happy, roughness: 0.8 });
    // BoxGeometry face order: +x, -x, +y, -y, +z, -z  → the face looks toward -y
    headMats[3] = fm;
    const head = new THREE.Mesh(B(400, 400, 400), headMats); head.position.set(0, 0, 1530); head.castShadow = true; gp.add(head);
    if (hat === 'inspector') { add(B(480, 480, 60), '#212529', 0, 0, 1760, gp); add(B(360, 360, 220), '#212529', 0, 0, 1880, gp); add(B(370, 370, 50), '#e5484d', 0, 0, 1800, gp); }
    if (hat === 'cap') { add(B(430, 430, 140), '#e5484d', 0, 0, 1790, gp); add(B(300, 220, 30), '#e5484d', 0, -300, 1735, gp); }
    if (hat === 'hair') { add(B(420, 420, 110), '#5c3b1e', 0, 0, 1780, gp); add(B(420, 90, 260), '#5c3b1e', 0, 160, 1640, gp); }
    let held = null;
    if (prop === 'clipboard') { held = new THREE.Group(); arms[0].add(held); held.position.set(0, -140, -560); add(B(280, 30, 360), '#b8864b', 0, 0, 0, held); add(B(230, 34, 280), '#ffffff', 0, -4, -20, held); }
    if (prop === 'brick') { held = new THREE.Group(); gp.add(held); add(B(560, 420, 420), '#d9480f', 0, 0, 0, held); }
    chars[name] = { gp: outer, body: gp, legs, arms, head, fm, faces, held };
  };
  makeChar('inspector', { skin: '#e0a878', shirt: '#495057', pants: '#212529', hat: 'inspector', prop: 'clipboard' });
  makeChar('kid', { skin: '#f6d3b3', shirt: '#e8892f', pants: '#3b5bdb', hat: 'cap', prop: 'brick' });
  makeChar('fan1', { skin: '#8d5a3b', shirt: '#12b3a0', pants: '#343a40', hat: 'hair' });
  makeChar('fan2', { skin: '#f3c89a', shirt: '#e5484d', pants: '#495057' });
  // crate the arm hands over
  const crate = new THREE.Group(); root.add(crate);
  add(B(150, 150, 150), '#e8892f', 0, 0, 0, crate); add(B(156, 30, 156), '#b35c12', 0, 0, 0, crate); crate.visible = false;
  // basketballs
  const ballTex = (() => { const cv = document.createElement('canvas'); cv.width = 512; cv.height = 256; const b = cv.getContext('2d');
    b.fillStyle = '#e8641b'; b.fillRect(0, 0, 512, 256); b.strokeStyle = '#2b1a10'; b.lineWidth = 10;
    for (const x of [0, 128, 256, 384]) { b.beginPath(); b.moveTo(x, 0); b.lineTo(x, 256); b.stroke(); }
    b.beginPath(); b.moveTo(0, 128); b.lineTo(512, 128); b.stroke(); const t = new THREE.CanvasTexture(cv); t.colorSpace = THREE.SRGBColorSpace; return t; })();
  const mkBall = r => { const m = new THREE.Mesh(new THREE.SphereGeometry(r, 32, 16), new THREE.MeshStandardMaterial({ map: ballTex, roughness: 0.7 })); m.castShadow = true; root.add(m); return m; };
  const kidBall = mkBall(150), armBall = mkBall(70); armBall.visible = false;
  // party house: flashing windows + disco cube
  const partyLights = [];
  for (let i = 0; i < 6; i++) { const m = add(B(60, 420, 420), '#ff4fd8', 7600 - 1540, -900 + (i % 3) * 900, GZ + 900 + Math.floor(i / 3) * 900, root, { emissive: '#ff4fd8', emissiveIntensity: 1.4 }); m.material = m.material.clone(); partyLights.push(m); }
  const disco = add(B(500, 500, 500), '#dddddd', 7600, 0, GZ + 4500, root, { metalness: 0.9, roughness: 0.15, emissive: '#6633ff', emissiveIntensity: 0.4 }); disco.material = disco.material.clone();
  const banner = (() => { const cv = document.createElement('canvas'); cv.width = 1024; cv.height = 256; const b = cv.getContext('2d');
    b.fillStyle = '#15191f'; b.fillRect(0, 0, 1024, 256); b.fillStyle = '#ffd43b'; b.font = '900 150px Montserrat, Arial'; b.textAlign = 'center'; b.textBaseline = 'middle'; b.fillText('PARTY 🎉', 512, 135);
    const t = new THREE.CanvasTexture(cv); t.colorSpace = THREE.SRGBColorSpace; const m = new THREE.Mesh(new THREE.PlaneGeometry(2400, 600), new THREE.MeshBasicMaterial({ map: t }));
    m.rotation.x = Math.PI / 2; m.rotation.y = -Math.PI / 2; m.position.set(7600 - 1560, 0, GZ + 2750); root.add(m); return m; })();
  // the "everybody else" robot: a chunky arm with a motor at every joint
  const dum = { root: new THREE.Group() }; dum.root.position.set(4700, 1900, GZ); dum.root.rotation.z = -2.62; root.add(dum.root);
  add(B(700, 700, 300), '#495057', 0, 0, 150, dum.root);
  const motorSticker = (() => { const cv = document.createElement('canvas'); cv.width = 256; cv.height = 128; const b = cv.getContext('2d');
    b.fillStyle = '#ffd43b'; b.fillRect(0, 0, 256, 128); b.fillStyle = '#15191f'; b.font = '900 52px Montserrat, Arial'; b.textAlign = 'center'; b.textBaseline = 'middle'; b.fillText('MOTOR', 128, 68);
    const t = new THREE.CanvasTexture(cv); t.colorSpace = THREE.SRGBColorSpace; return new THREE.MeshBasicMaterial({ map: t }); })();
  const motorAt = (parent, z) => { const m = new THREE.Mesh(new THREE.CylinderGeometry(260, 260, 520, 24), mat('#2b2f36', { metalness: 0.5, roughness: 0.4 })); m.rotation.z = Math.PI / 2; m.position.set(0, 0, z); m.castShadow = true; parent.add(m);
    for (const sx of [-1, 1]) { const st = new THREE.Mesh(new THREE.PlaneGeometry(300, 150), motorSticker); st.rotation.set(Math.PI / 2, sx * Math.PI / 2, 0); st.position.set(sx * 262, 0, z); parent.add(st); } };
  dum.sh = new THREE.Group(); dum.sh.position.set(0, 0, 400); dum.root.add(dum.sh); motorAt(dum.sh, 0);
  add(B(260, 260, 1500), '#adb5bd', 0, 0, 750, dum.sh);
  dum.el = new THREE.Group(); dum.el.position.set(0, 0, 1500); dum.sh.add(dum.el); motorAt(dum.el, 0);
  add(B(220, 1300, 220), '#adb5bd', 0, -650, 0, dum.el);
  dum.wr = new THREE.Group(); dum.wr.position.set(0, -1300, 0); dum.el.add(dum.wr); motorAt(dum.wr, 0);
  add(B(300, 300, 300), '#868e96', 0, -300, 0, dum.wr);
  const sweat = []; for (let i = 0; i < 3; i++) { const d = add(new THREE.SphereGeometry(60, 12, 8), '#74c0fc', 0, 0, 0, root, { roughness: 0.1 }); sweat.push(d); }
  // shadow camera covering the town
  keyLight.position.set(-2500, -5200, 9000); keyLight.target.position.set(3000, 0, GZ);
  const sc = keyLight.shadow.camera; sc.left = -10000; sc.right = 10000; sc.top = 10000; sc.bottom = -10000; sc.far = 30000; sc.updateProjectionMatrix();
  keyLight.shadow.mapSize.set(4096, 4096); keyLight.shadow.map?.dispose(); keyLight.shadow.map = null;
  keyLight.castShadow = true;
  if (window.__beauty) window.__beauty.floor.visible = false;
  root.traverse(o => { if (o.isMesh) { o.castShadow = true; o.receiveShadow = true; } });

  const partyLamp = new THREE.PointLight('#ff6ad5', 3.5, 9000, 1.2); partyLamp.position.set(5400, 0, GZ + 2200); scene.add(partyLamp);
  // per-frame state: { chars: { name: { x, y, face(deg), walk, wave, armL, armR, lean, fall, jump, mood, visible, holdOut } }, crate, clouds }
  window.__town = {
    GZ, armFloor,
    update(st) {
      for (const [name, s] of Object.entries(st.chars || {})) {
        const c = chars[name]; if (!c) continue;
        c.gp.visible = s.visible !== false;
        c.gp.position.set(s.x || 0, s.y || 0, GZ + 24 + (s.jump || 0));
        c.gp.rotation.set(0, 0, 0); c.gp.rotateZ((s.face || 0) * Math.PI / 180); c.gp.rotateX(-(s.fall || 0) * Math.PI / 180);
        c.body.position.z = s.bob || 0;
        const w = Math.sin((s.walk || 0) * Math.PI * 2) * 0.6;
        c.legs[0].rotation.x = w; c.legs[1].rotation.x = -w;
        c.arms[0].rotation.x = -w * 0.8 + (s.armL || 0) * Math.PI / 180;
        c.arms[1].rotation.x = w * 0.8 + (s.armR || 0) * Math.PI / 180;
        if (s.wave) { c.arms[1].rotation.x = Math.PI * 0.9; c.arms[1].rotation.y = Math.sin(s.wave * Math.PI * 2) * 0.45; } else c.arms[1].rotation.y = 0;
        c.gp.children.forEach(() => {});
        c.fm.map = c.faces[s.mood || 'happy']; c.fm.needsUpdate = true;
        if (c.held && name === 'kid') { const out = s.holdOut ?? 0.3; c.held.visible = s.brick !== false;
          c.held.position.set(0, -260 - out * 700, 1150 - out * 120); c.arms[0].rotation.x = c.arms[1].rotation.x = -Math.PI / 2 * (0.6 + out * 0.4); }
      }
      if (st.crate) { crate.visible = st.crate.visible !== false; if (st.crate.at) { const p = window.__center(st.crate.at); if (p) crate.position.set(p[0] + (st.crate.dx || 0), p[1] + (st.crate.dy || 0), p[2] + (st.crate.dz || 0)); } else crate.position.set(...st.crate.pos); }
      root.visible = st.town !== false; partyLamp.visible = st.town !== false;
      clouds.position.x = (st.clouds || 0);
      if (st.kidBall) { kidBall.visible = st.kidBall.visible !== false; kidBall.position.set(st.kidBall.x, st.kidBall.y, GZ + 24 + 150 + st.kidBall.z); kidBall.rotation.x = st.kidBall.z / 300; }
      else kidBall.visible = false;
      if (st.armBall != null) { const tp = window.__center('YawDriven'); armBall.visible = !!tp;
        if (tp) { const k = Math.abs(Math.cos(st.armBall * Math.PI)); armBall.position.set(tp[0], tp[1], armFloor + 70 + k * Math.max(0, tp[2] - 150 - armFloor - 70)); } } else armBall.visible = false;
      const party = st.party || 0;
      partyLights.forEach((m, i) => { const h = ((party * 1.7 + i * 0.17) % 1); m.material.color.setHSL(h, 1, 0.6); m.material.emissive.setHSL(h, 1, 0.5); });
      disco.rotation.z = party * 2; disco.material.emissive.setHSL((party * 0.9) % 1, 1, 0.45);
      partyLamp.color.setHSL((party * 1.3) % 1, 1, 0.6);
      if (st.dummy) { const d = st.dummy; dum.root.visible = d.visible !== false;
        dum.sh.rotation.x = (d.sh || 0) * Math.PI / 180; dum.el.rotation.x = (d.el || 0) * Math.PI / 180; dum.wr.rotation.x = (d.wr || 0) * Math.PI / 180;
        dum.root.updateMatrixWorld(true); const w = new THREE.Vector3(0, -300, 200).applyMatrix4(dum.wr.matrixWorld);
        sweat.forEach((m, i) => { m.visible = !!d.sweat; const ph = ((d.sweatT || 0) + i / 3) % 1; m.position.set(w.x + (i - 1) * 140, w.y, w.z + 250 - ph * 700); m.scale.setScalar(1 - ph * 0.5); });
      }
      return true;
    },
  };
  return true;
}
export const townSetupJs = `(${pageSetup.toString()})(${TABLE_H})`;
