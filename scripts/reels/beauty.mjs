// Reel-only "beauty" pass: soft key-light shadows on a shadow-catcher floor.
export const beautyJs = `(() => {
  const { THREE, renderer, scene, keyLight, getGrid } = window.cadIde.internals;
  if (window.__beauty) return true;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  const box = new THREE.Box3();
  for (const p of window.cadIde.getParts()) { if (p.mesh.visible) box.expandByObject(p.mesh); }
  const floorZ = box.min.z - 0.5;
  keyLight.position.set(500, -700, 1600);
  keyLight.target.position.set(0, 150, floorZ); scene.add(keyLight.target);
  keyLight.castShadow = true;
  const sc = keyLight.shadow.camera; sc.left = -1400; sc.right = 1400; sc.top = 1400; sc.bottom = -1400; sc.near = 10; sc.far = 5000;
  keyLight.shadow.mapSize.set(4096, 4096); keyLight.shadow.bias = -0.0004; keyLight.shadow.normalBias = 1.5; keyLight.shadow.radius = 6;
  sc.updateProjectionMatrix();
  scene.traverse(o => { if (o.isMesh) { o.castShadow = true; o.receiveShadow = true; } });
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(8000, 8000), new THREE.ShadowMaterial({ opacity: 0.16 }));
  floor.position.set(0, 0, floorZ); floor.receiveShadow = true; floor.name = '__floor'; scene.add(floor);
  window.__beauty = { floor };
  return true; })()`;
// in xray mode transparent parts cast hard blobs: turn shadows off there
export const shadowsJs = on => `(() => { const s = window.__beauty; if (!s) return true;
  window.cadIde.internals.keyLight.castShadow = ${on} || !!window.__town; s.floor.visible = ${on} && !window.__town; return true; })()`;
