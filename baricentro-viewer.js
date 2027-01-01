// Visualizzatore 3D del modello GLB pubblicato da Baricentro.
// Modulo ES caricato solo al clic su «Apri modello 3D» (lazy).
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

let viewerState = null;

function disposeViewerState() {
  const st = viewerState;
  if (!st) return;
  viewerState = null;
  try { st.disposed = true; } catch (e) {}
  if (st.raf) cancelAnimationFrame(st.raf);
  try { if (st.ro) st.ro.disconnect(); } catch (e) {}
  window.removeEventListener('resize', st.onResize);
  try { if (st.controls) st.controls.dispose(); } catch (e) {}
  try {
    if (st.scene) {
      st.scene.traverse((obj) => {
        if (obj.geometry && typeof obj.geometry.dispose === 'function') obj.geometry.dispose();
        if (obj.material) {
          const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
          mats.forEach((m) => {
            if (!m) return;
            Object.keys(m).forEach((key) => {
              const val = m[key];
              if (val && val.isTexture && typeof val.dispose === 'function') val.dispose();
            });
            if (typeof m.dispose === 'function') m.dispose();
          });
        }
      });
    }
  } catch (e) {}
  try { if (st.renderer) { st.renderer.dispose(); if (st.renderer.forceContextLoss) st.renderer.forceContextLoss(); } } catch (e) {}
  try {
    if (st.renderer && st.renderer.domElement && st.renderer.domElement.parentNode) {
      st.renderer.domElement.parentNode.removeChild(st.renderer.domElement);
    }
  } catch (e) {}
  try { st.container.innerHTML = ''; } catch (e) {}
}

export function disposeBaricentroViewer() {
  disposeViewerState();
}

function showError(container, url) {
  container.innerHTML = '';
  const box = document.createElement('div');
  box.className = 'baricentro-viewer-error';
  const msg = document.createElement('p');
  msg.textContent = 'Modello 3D non caricato.';
  box.appendChild(msg);
  if (url) {
    const link = document.createElement('a');
    link.href = url;
    link.target = '_blank';
    link.rel = 'noopener';
    link.textContent = 'Apri il file GLB';
    box.appendChild(link);
  }
  container.appendChild(box);
}

export function showBaricentroGLB(container, url, title) {
  disposeViewerState();
  if (!container || !url) return false;
  container.classList.remove('hidden');
  container.innerHTML = '';

  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
  } catch (err) {
    showError(container, url);
    return false;
  }

  const width = Math.max(container.clientWidth || 0, 320);
  const height = Math.max(container.clientHeight || 0, 320);
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setSize(width, height);
  renderer.setClearColor(0x000000, 0);
  renderer.domElement.className = 'baricentro-viewer-canvas';
  renderer.domElement.setAttribute('aria-label', title ? `Modello 3D: ${title}` : 'Modello 3D');
  container.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(40, width / height, 0.1, 100000);
  camera.position.set(0, 0, 100);

  scene.add(new THREE.AmbientLight(0xffffff, 0.75));
  const keyLight = new THREE.DirectionalLight(0xffffff, 1.5);
  keyLight.position.set(3, 5, 4);
  scene.add(keyLight);
  const fillLight = new THREE.DirectionalLight(0x9bb8ff, 0.7);
  fillLight.position.set(-4, -2, -3);
  scene.add(fillLight);

  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.enablePan = true;

  const st = {
    disposed: false,
    raf: 0,
    ro: null,
    renderer,
    scene,
    camera,
    controls,
    container,
    onResize: null,
  };
  viewerState = st;

  const resize = () => {
    if (st.disposed) return;
    const w = Math.max(container.clientWidth || 0, 1);
    const h = Math.max(container.clientHeight || 0, 1);
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  };
  st.onResize = resize;
  window.addEventListener('resize', resize);
  if (typeof ResizeObserver === 'function') {
    st.ro = new ResizeObserver(resize);
    st.ro.observe(container);
  }

  const render = () => {
    if (st.disposed) return;
    st.raf = requestAnimationFrame(render);
    controls.update();
    renderer.render(scene, camera);
  };
  render();

  const loader = new GLTFLoader();
  loader.load(
    url,
    (gltf) => {
      if (st.disposed) {
        // Il viewer è stato chiuso prima della fine del caricamento: libera subito.
        gltf.scene.traverse((obj) => {
          if (obj.geometry && typeof obj.geometry.dispose === 'function') obj.geometry.dispose();
          if (obj.material) {
            const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
            mats.forEach((m) => { if (m && typeof m.dispose === 'function') m.dispose(); });
          }
        });
        return;
      }
      scene.add(gltf.scene);
      const box = new THREE.Box3().setFromObject(gltf.scene);
      const size = new THREE.Vector3();
      const center = new THREE.Vector3();
      box.getSize(size);
      box.getCenter(center);
      const maxDim = Math.max(size.x, size.y, size.z) || 1;
      const fitHeight = maxDim / (2 * Math.tan((camera.fov * Math.PI) / 360));
      const fitWidth = fitHeight / (camera.aspect || 1);
      const distance = Math.max(fitHeight, fitWidth) * 1.35;
      const dir = new THREE.Vector3(1, 0.75, 1).normalize();
      camera.near = Math.max(distance / 1000, 0.01);
      camera.far = distance * 100;
      camera.position.copy(center).addScaledVector(dir, distance);
      camera.updateProjectionMatrix();
      controls.target.copy(center);
      controls.minDistance = maxDim * 0.05;
      controls.maxDistance = distance * 12;
      controls.update();
    },
    undefined,
    () => {
      if (st.disposed) return;
      disposeViewerState();
      showError(container, url);
    }
  );

  return true;
}
