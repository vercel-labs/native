// Orbit, a launch page in four chapters: the page's scroll position pulls a camera in on a small
// satellite and drives its assembly — the dish opens and the solar wings swing out from folded to
// deployed — while sticky copy panels and a chapter readout follow the scroll. A pointer adds a
// little parallax; reduced motion holds the camera still. Everything uses the standard web APIs the
// Native SDK runtime provides: WebGL2, pointer and scroll events, and requestAnimationFrame.

import {
  BufferAttribute,
  BufferGeometry,
  BoxGeometry,
  CircleGeometry,
  Color,
  CylinderGeometry,
  DirectionalLight,
  Fog,
  Group,
  HemisphereLight,
  Mesh,
  MeshStandardMaterial,
  PerspectiveCamera,
  Points,
  PointsMaterial,
  PointLight,
  Scene,
  SphereGeometry,
  TorusGeometry,
  WebGLRenderer,
} from "three";

const page = document.getElementById("page") as HTMLElement;
const canvas = document.getElementById("scene") as HTMLCanvasElement;
const progress = document.getElementById("progress") as HTMLElement;
const dots = document.getElementById("dots") as HTMLElement;
const state = document.getElementById("state") as HTMLElement;

const NAMES = ["Approach", "Assemble", "Orbit", "Signal"];
const CAMERA_PATH: [number, number, number][] = [
  [1.2, 4.2, 18.5],
  [3.4, 1.4, 6.4],
  [3.2, 0.4, 5.4],
  [2.9, 3.0, 3.8],
];
const LOOK_AT = { x: 3.2, y: 0.15, z: 0 };
const still = window.matchMedia("(prefers-reduced-motion: reduce)");

const renderer = new WebGLRenderer({ canvas: canvas, antialias: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
renderer.setClearColor(0x05070f, 1);

const scene = new Scene();
scene.fog = new Fog(0x05070f, 9, 24);
const camera = new PerspectiveCamera(44, 1, 0.1, 70);

const GOLD = new MeshStandardMaterial({ color: 0xffcf70, emissive: 0x3a2606, metalness: 0.55, roughness: 0.3 });
const GOLD_DARK = new MeshStandardMaterial({ color: 0x8a6a2c, metalness: 0.95, roughness: 0.34 });
const STEEL = new MeshStandardMaterial({ color: 0xa9b8cf, metalness: 0.9, roughness: 0.22 });
const PANEL = new MeshStandardMaterial({ color: 0x1b3f78, metalness: 0.75, roughness: 0.2, emissive: 0x071a33 });
const CELL = new MeshStandardMaterial({ color: 0x9fc8f2, metalness: 0.6, roughness: 0.18, emissive: 0x123a66 });
const DISH = new MeshStandardMaterial({ color: 0xc9d3e2, metalness: 0.6, roughness: 0.28, side: 2 });

const satellite = new Group();
satellite.position.set(3.2, 0.1, 0);
scene.add(satellite);

const body = new Mesh(new CylinderGeometry(0.55, 0.55, 1.95, 36), GOLD);
satellite.add(body);
for (let i = 0; i < 3; i++) {
  const ridge = new Mesh(new TorusGeometry(0.57, 0.022, 10, 48), GOLD_DARK);
  ridge.rotation.x = Math.PI / 2;
  ridge.position.y = -0.62 + i * 0.62;
  satellite.add(ridge);
}

const mast = new Mesh(new CylinderGeometry(0.04, 0.04, 1.05, 12), STEEL);
mast.position.set(0, 1.45, 0);
satellite.add(mast);

const dishPivot = new Group();
dishPivot.position.set(0, 1.9, 0);
satellite.add(dishPivot);
const dish = new Mesh(new CylinderGeometry(1.05, 0.16, 0.42, 40, 1, true), DISH);
dishPivot.add(dish);
const dishBack = new Mesh(new CircleGeometry(0.16, 24), DISH);
dishBack.rotation.x = Math.PI / 2;
dishBack.position.y = -0.21;
dishPivot.add(dishBack);
const feed = new Mesh(new CylinderGeometry(0.035, 0.035, 0.62, 10), STEEL);
feed.position.set(0, 0.52, 0);
dishPivot.add(feed);
const feedTip = new Mesh(new SphereGeometry(0.09, 16, 12), new MeshStandardMaterial({ color: 0x9fe8ff, emissive: 0x3fc9f0 }));
feedTip.position.set(0, 0.9, 0);
dishPivot.add(feedTip);

const wingMaterial = PANEL;
const wings: Group[] = [];
const struts: Mesh[] = [];
for (let side = 0; side < 2; side++) {
  const left = side === 0 ? -1 : 1;
  const wing = new Group();
  satellite.add(wing);
  const panel = new Mesh(new BoxGeometry(2.1, 1.5, 0.06), wingMaterial);
  wing.add(panel);
  for (let i = 1; i < 4; i++) {
    const line = new Mesh(new BoxGeometry(0.025, 1.52, 0.02), CELL);
    line.position.x = -1.05 + i * 0.525;
    line.position.z = 0.05;
    wing.add(line);
  }
  for (let i = 1; i < 3; i++) {
    const line = new Mesh(new BoxGeometry(2.12, 0.025, 0.02), CELL);
    line.position.y = -0.75 + i * 0.5;
    line.position.z = 0.05;
    wing.add(line);
  }
  wings.push(wing);
  for (let i = 0; i < 2; i++) {
    const strut = new Mesh(new CylinderGeometry(0.035, 0.035, 1, 10), STEEL);
    strut.rotation.z = Math.PI / 2;
    satellite.add(strut);
    struts.push(strut);
  }
  void left;
}

const ring = new Mesh(new TorusGeometry(1.95, 0.016, 8, 160), new MeshStandardMaterial({ color: 0x7dd3fc, emissive: 0x1e6f8f, roughness: 0.5 }));
ring.position.set(3.2, 0.1, 0);
ring.rotation.set(Math.PI / 2.3, 0.2, 0);
scene.add(ring);

const probe = new Mesh(new SphereGeometry(0.26, 24, 14), new MeshStandardMaterial({ color: 0x7dd3fc, emissive: 0x14526b, metalness: 0.35, roughness: 0.35 }));
probe.position.set(5.3, 1.2, -0.5);
scene.add(probe);
const probeLight = new PointLight(0x7dd3fc, 8, 9, 2);
probeLight.position.copy(probe.position);
scene.add(probeLight);

const starPositions = new Float32Array(420 * 3);
for (let i = 0; i < 420; i++) {
  const radius = 6 + ((i * 37) % 90) / 10;
  const angle = (i * 2.399963) % (Math.PI * 2);
  starPositions[i * 3] = Math.cos(angle) * radius;
  starPositions[i * 3 + 1] = ((i * 53) % 70) / 10 - 3.5;
  starPositions[i * 3 + 2] = Math.sin(angle) * radius;
}
const stars = new Points(
  new BufferGeometry().setAttribute("position", new BufferAttribute(starPositions, 3)),
  new PointsMaterial({ color: new Color(0xaebfe0), size: 0.04, sizeAttenuation: true }),
);
scene.add(stars);

scene.add(new HemisphereLight(0x8db6ff, 0x0b1020, 1.35));
const keyLight = new DirectionalLight(0xfff1dc, 5.6);
keyLight.position.set(7, 9, 8);
scene.add(keyLight);
const rimLight = new PointLight(0x69d2ff, 22, 30, 2);
rimLight.position.set(-3.5, 4.5, 6.5);
scene.add(rimLight);
const fillLight = new PointLight(0xa9c6ff, 11, 24, 2);
fillLight.position.set(8, 2, 9);
scene.add(fillLight);
const frontLight = new PointLight(0xffffff, 26, 26, 2);
frontLight.position.set(4.6, 2.6, 9);
scene.add(frontLight);
const satelliteFill = new PointLight(0xffe2b0, 22, 14, 2);
satelliteFill.position.set(4.2, 2.6, 5.2);
scene.add(satelliteFill);

let targetProgress = 0;
let eased = 0;
let paraX = 0;
let paraY = 0;
let wantX = 0;
let wantY = 0;
let chapter = 0;
let running = true;
let last = 0;

function chapterAt(value: number): number {
  const index = Math.floor(value * NAMES.length);
  return Math.max(0, Math.min(NAMES.length - 1, index));
}

function setChapter(index: number): void {
  if (index === chapter) return;
  chapter = index;
  progress.textContent = String(index + 1).padStart(2, "0") + " / 04 · " + NAMES[index];
  const all = dots.children;
  for (let i = 0; i < all.length; i++) {
    (all[i] as HTMLElement).className = i === index ? "dot on" : "dot";
  }
}

function readScroll(): void {
  const max = Math.max(1, page.scrollHeight - page.clientHeight);
  targetProgress = Math.max(0, Math.min(1, page.scrollTop / max));
  setChapter(chapterAt(targetProgress));
  if (still.matches && !running) {
    // Reduced motion draws one still frame per scroll, inside a frame callback.
    eased = targetProgress;
    running = true;
    requestAnimationFrame(frame);
  }
}

function resize(): void {
  const width = window.innerWidth;
  const height = window.innerHeight;
  renderer.setSize(width, height, false);
  camera.aspect = width / Math.max(1, height);
  camera.updateProjectionMatrix();
  // A resize discards the drawing buffer. The moving path draws the next frame anyway; the still
  // path has no loop, so it draws one at the new size.
  if (still.matches && !running) {
    running = true;
    requestAnimationFrame(frame);
  }
}

for (let i = 0; i < NAMES.length; i++) {
  const dot = document.createElement("span");
  dot.className = i === 0 ? "dot on" : "dot";
  dots.appendChild(dot);
}

page.addEventListener("scroll", readScroll);
window.addEventListener("resize", resize);
page.addEventListener("pointermove", (event: PointerEvent) => {
  wantX = (event.clientX / Math.max(1, window.innerWidth) - 0.5) * 0.5;
  wantY = (event.clientY / Math.max(1, window.innerHeight) - 0.5) * 0.25;
  state.textContent = "Parallax " + (wantX >= 0 ? "+" : "") + wantX.toFixed(2);
});

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

/** The assembly eases in over the second chapter: nothing moves before it starts. */
function assemblyAt(value: number): number {
  return clamp01((value - 0.12) / 0.23);
}

function frame(now: number): void {
  if (!running) return;
  const dt = last === 0 ? 16 : Math.min(48, now - last);
  last = now;
  eased += (targetProgress - eased) * Math.min(1, dt / 240);
  paraX += (wantX - paraX) * Math.min(1, dt / 180);
  paraY += (wantY - paraY) * Math.min(1, dt / 180);

  const span = eased * (CAMERA_PATH.length - 1);
  const from = Math.min(CAMERA_PATH.length - 2, Math.floor(span));
  const t = clamp01(span - from);
  const a = CAMERA_PATH[from];
  const b = CAMERA_PATH[from + 1];
  camera.position.set(
    a[0] + (b[0] - a[0]) * t + paraX,
    a[1] + (b[1] - a[1]) * t + paraY,
    a[2] + (b[2] - a[2]) * t,
  );
  camera.lookAt(LOOK_AT.x, LOOK_AT.y, LOOK_AT.z);

  const assembly = assemblyAt(targetProgress);
  dishPivot.rotation.x = 0.5 + assembly * 1.05;
  dishPivot.scale.setScalar(0.5 + assembly * 0.5);
  for (let i = 0; i < wings.length; i++) {
    const left = i === 0 ? -1 : 1;
    const wing = wings[i];
    wing.position.set(left * (0.7 + assembly * 0.6), 0.1, 0);
    wing.rotation.y = left * (1.45 - assembly * 1.45);
    wing.rotation.x = -0.12;
    wing.scale.setScalar(0.22 + assembly * 0.78);
  }
  for (let i = 0; i < struts.length; i++) {
    const left = i < 2 ? -1 : 1;
    const strut = struts[i];
    const inner = 0.55;
    const outer = 0.7 + assembly * 0.6 - 1.05;
    const length = Math.max(0.05, Math.abs(outer) - inner);
    strut.position.set(left * (inner + length / 2), i % 2 === 0 ? 0.42 : -0.22, 0);
    strut.scale.y = length;
  }
  satellite.rotation.y = eased * Math.PI * 0.35 + paraX * 0.3;
  satellite.rotation.z = Math.sin(eased * Math.PI * 2) * 0.1;
  ring.rotation.z = eased * Math.PI * 0.8;
  stars.rotation.y = eased * Math.PI * 0.3;
  probe.position.y = 1.2 + Math.sin(eased * Math.PI * 2.5) * 0.14;
  renderer.render(scene, camera);
  if (still.matches) running = false;
  else requestAnimationFrame(frame);
}

function start(): void {
  resize();
  readScroll();
  progress.textContent = "01 / 04 · " + NAMES[0];
  state.textContent = "Ready";
  if (still.matches) {
    targetProgress = 0;
    eased = 0;
    running = true;
    requestAnimationFrame(frame);
  } else {
    requestAnimationFrame(frame);
  }
}

if (typeof ResizeObserver === "function") {
  const observer = new ResizeObserver(() => resize());
  observer.observe(page);
}
start();
