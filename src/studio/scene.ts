import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { HDRLoader } from "three/addons/loaders/HDRLoader.js";
import { EffectComposer } from "three/addons/postprocessing/EffectComposer.js";
import { GTAOPass } from "three/addons/postprocessing/GTAOPass.js";
import { OutputPass } from "three/addons/postprocessing/OutputPass.js";
import { RenderPass } from "three/addons/postprocessing/RenderPass.js";
import { CSS2DObject, CSS2DRenderer } from "three/addons/renderers/CSS2DRenderer.js";
import type { Color } from "../shared/plan.ts";
import {
  BIN,
  CNC,
  CONVEYOR,
  CellState,
  DEFAULT_CELL,
  FLOOR_Y,
  KINDS,
  LOCATIONS,
  LOCATION_BY_ID,
  PALLET_SIZE,
  PARTS_TABLE,
  PEDESTAL_HEIGHT,
  currentCell,
  loadCell,
  machineParts,
  stationSlots,
  stationWallTop,
  type Aabb,
  type CellDefinition,
  type ObjectState,
  type StationDef,
} from "./cell.ts";
import { currentArm, type Joints } from "./kinematics.ts";
import { boxLabel, conveyor, euroPallet, fixtureTable, kit, rbox } from "./props.ts";
import { RobotModel } from "./robot.ts";
import { separation, type Separation } from "./safety.ts";

const BOX_COLORS: Record<Color, number> = {
  red: 0xd6452b,
  blue: 0x2f6fdb,
  yellow: 0xe8b53a,
  green: 0x2eaf6b,
};

/** The twin's own marks (path, slots, reach): one cool colour. Orange is kept for safety. */
const TWIN = 0x7cc4ff;
/** Shop floor and background: one graphite, a step apart, so machines stand out. */
const BACKDROP = 0x1e2125;
const SHOP_FLOOR = 0x24272c;
const CELL_PLATE = 0x2c3036;

/** Where the effects choice is kept, shared by the Studio and the app. */
const EFFECTS_KEY = "kata.effects";

/**
 * Effects (ambient occlusion, soft shadows, the shaded grid, full pixel density) unless the
 * person turned them off, or the browser is drawing in software, where they would load the CPU.
 */
function effectsWanted(renderer: THREE.WebGLRenderer): boolean {
  try {
    const kept = localStorage.getItem(EFFECTS_KEY);
    if (kept === "on" || kept === "off") return kept === "on";
  } catch {
    // Storage blocked: decide from the renderer.
  }
  return !softwareRendering(renderer);
}

/** SwiftShader, llvmpipe and friends: WebGL running on the CPU. */
function softwareRendering(renderer: THREE.WebGLRenderer): boolean {
  const gl = renderer.getContext();
  const info = gl.getExtension("WEBGL_debug_renderer_info");
  const name = String(info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));
  return /swiftshader|llvmpipe|softpipe|software|basic render/i.test(name);
}

/** Standard camera views for the toolbar. */
export type CameraView = "iso" | "top" | "front" | "side";

const RAW = new THREE.MeshStandardMaterial({ color: 0x8e959e, roughness: 0.62, metalness: 0.55 });
const MACHINED = new THREE.MeshStandardMaterial({ color: 0xdfe3e8, roughness: 0.18, metalness: 0.95 });
const ANODISED = new THREE.MeshStandardMaterial({ color: 0xf26a1b, roughness: 0.3, metalness: 0.6 });

/** The moving parts of one machine station, and where it stands. */
interface MachineRig {
  hatch: THREE.Mesh;
  spindle: THREE.Mesh;
  beacon: THREE.MeshStandardMaterial;
  cutLight: THREE.PointLight;
  at: { x: number; w: number; k: number };
}

/** Whether an object sits on a station of kind conveyor, whatever the station is called. */
function onBelt(o: ObjectState): boolean {
  return LOCATION_BY_ID.get(o.location)?.kind === "conveyor";
}

function tag(text: string, tone: "warn" | "bad" | "info"): CSS2DObject {
  const el = document.createElement("div");
  el.className = `cell-tag cell-tag--${tone}`;
  el.textContent = text;
  return new CSS2DObject(el);
}

export class CellScene {
  /** The arm on the pedestal; setCell() swaps it when a cell needs another model. */
  robot = new RobotModel();
  /** The arm being drawn: the previous one stays up until a swapped-in arm's mesh has loaded. */
  private shownRobot = this.robot;
  private readonly renderer: THREE.WebGLRenderer;
  private readonly labels = new CSS2DRenderer();
  private readonly scene = new THREE.Scene();
  private readonly noticeEl = document.createElement("a");
  private readonly camera = new THREE.PerspectiveCamera(38, 1, 0.05, 50);
  private key?: THREE.DirectionalLight;
  private rim?: THREE.DirectionalLight;
  private floorMesh?: THREE.Mesh;
  private grid?: THREE.Mesh;
  /** Plain 1 m lines, shown instead of the shaded grid when effects are off. */
  private simpleGrid?: THREE.LineSegments;
  /** Ambient occlusion, soft shadows, the shaded grid and full pixel density; see setEffects. */
  effects = true;
  private composer: EffectComposer | null = null;
  /** The tool frame at the tip while a program is loaded: X red, Y green, Z blue. */
  private readonly tcpAxes = new THREE.Group();
  /** The selected or running step's target: a ring, a point and its step. */
  private target: THREE.Group | null = null;
  /** The arm's reach on the floor: a faint area, its edge, and the distance. */
  private readonly reach = new THREE.Group();
  private showReach = true;
  /** Where the camera rests for this arm (Iso), and a move in progress to a standard view. */
  private home = { pos: new THREE.Vector3(2.6, 2.45, 3.2), target: new THREE.Vector3(0, 0.4, 0) };
  private flight: { pos: THREE.Vector3; target: THREE.Vector3 } | null = null;
  /** Corner axes: the controller's base frame, turning with the view. */
  private readonly gizmoScene = new THREE.Scene();
  /** Photo mode: no corner axes. */
  private photographing = false;
  private readonly gizmoCamera = new THREE.OrthographicCamera(-1.7, 1.7, 1.7, -1.7, 0.1, 10);
  /** Resolves when the robot, boxes and lighting have loaded. */
  readonly assets: Promise<void>;
  private readonly controls: OrbitControls;
  // Everything cell-related lives in the robot base frame, on top of the pedestal.
  private readonly world = new THREE.Group();
  /** Everything built for the current cell's stations; replaced by setCell(). */
  private readonly fixtures = new THREE.Group();
  /** Every machine in the cell, by station id; refilled by buildCell(). */
  private readonly machines = new Map<string, MachineRig>();
  private readonly meshes = new Map<string, THREE.Object3D>();
  private readonly finishedParts = new Map<string, THREE.Object3D>();
  private path: THREE.Line | null = null;
  private trace: THREE.Mesh | null = null;

  // Moving belt
  private readonly beltTexture = beltTexture();
  private beltSpeed = 0;
  private rideSpeed = 0.45;
  /** How far the belt surface has travelled, m, and how fast it is going now, m/s. */
  private beltPos = 0;
  private beltVel = 0;
  /**
   * Boxes riding the belt, locked to its surface: the belt position when they were
   * queued, where they ride from and to, and how much belt passes before they set off.
   */
  private readonly arrivals = new Map<string, { s0: number; fromX: number; toX: number; lead: number }>();

  // Poly Haven models (CC0): cardboard box and crate templates
  private readonly templates: { box?: THREE.Object3D; crate?: THREE.Object3D } = {};
  private pmrem!: THREE.PMREMGenerator;
  /** Poly Haven bins and crates (CC0), loaded once and cloned per station. */
  private readonly models = new Map<string, Promise<THREE.Object3D | null>>();

  // Camera behaviour: a slow orbit until someone touches it, then optional follow.
  follow = true;
  private following = false;
  private readonly focus = new THREE.Vector3(0, 0.4, 0);
  private readonly tipWorld = new THREE.Vector3();

  // A person the viewer can drag into the cell, and the safety zones around the arm
  private readonly person = new THREE.Group();
  private readonly zones: { mesh: THREE.Mesh; material: THREE.MeshBasicMaterial }[] = [];
  /** The scanner fields for this cell and arm, ISO 13855 (safety.ts). */
  separation: Separation = separation(DEFAULT_CELL, currentArm());
  private dragging = false;
  private readonly raycaster = new THREE.Raycaster();
  private readonly floor = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
  safety: { present: boolean; distance: number; factor: number; zone: "clear" | "slow" | "stop" } = {
    present: false,
    distance: Infinity,
    factor: 1,
    zone: "clear",
  };

  // Vision camera, rendered picture-in-picture with detections on top
  vision = false;
  private readonly visionCamera = new THREE.PerspectiveCamera(58, 1.6, 0.05, 10);
  private readonly visionEl: HTMLElement;
  private readonly visionBoxes: HTMLElement;
  private lastState: CellState | null = null;

  constructor(private readonly host: HTMLElement) {
    this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: "high-performance" });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.shadowMap.enabled = true;
    // PCF with a blur radius: soft edges without the removed PCFSoftShadowMap.
    this.renderer.shadowMap.type = THREE.PCFShadowMap;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    host.append(this.renderer.domElement);

    // Soft studio reflections on every metal and painted surface
    const pmrem = new THREE.PMREMGenerator(this.renderer);
    this.pmrem = pmrem;
    this.scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    this.scene.environmentIntensity = 0.45;

    this.visionEl = document.createElement("div");
    this.visionEl.className = "vision";
    this.visionEl.hidden = true;
    this.visionEl.innerHTML =
      '<div class="vision__bar"><span class="vision__rec"></span>CAM 1 · Infeed vision</div><div class="vision__boxes"></div>';
    this.visionBoxes = this.visionEl.querySelector(".vision__boxes")!;
    host.append(this.visionEl);

    // Inline, so the notice reads the same on every page that shows a cell.
    this.noticeEl.className = "model-notice";
    this.noticeEl.href = "/models/UR_GRAPHICAL_DOCUMENTATION_TERMS.txt";
    this.noticeEl.target = "_blank";
    this.noticeEl.rel = "noopener";
    this.noticeEl.style.cssText =
      "position:absolute;left:16px;bottom:var(--model-notice-bottom,12px);max-width:min(60%,430px);font-size:10px;line-height:1.35;color:rgba(255,255,255,0.55);text-decoration:none;z-index:1";
    host.append(this.noticeEl);
    this.showNotice();

    this.labels.domElement.className = "cell-labels";
    host.append(this.labels.domElement);

    this.scene.background = new THREE.Color(BACKDROP);
    this.scene.fog = new THREE.Fog(BACKDROP, 9, 22);
    this.world.position.y = PEDESTAL_HEIGHT;
    this.scene.add(this.world);

    this.camera.position.set(2.6, 2.45, 3.2);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.target.set(0, 0.4, 0);
    this.controls.enableDamping = true;
    this.controls.minDistance = 1.8;
    this.controls.maxDistance = 7;
    this.controls.maxPolarAngle = Math.PI * 0.47;
    // A workspace, not a showroom: the view holds still until someone moves it.
    this.controls.autoRotate = false;
    this.controls.update();
    // Hands on the camera: stop the follow cam and any move to a standard view.
    this.controls.addEventListener("start", () => {
      this.controls.autoRotate = false;
      this.following = false;
      this.flight = null;
    });

    this.addLights();
    this.addFloor();
    this.layReach();
    this.buildGizmo();
    this.buildTcpAxes();
    this.effects = effectsWanted(this.renderer);
    this.applyEffects();
    this.world.add(this.fixtures);
    this.buildCell(DEFAULT_CELL);
    this.addPerson();
    this.world.add(this.robot.root);
    this.assets = this.loadAssets();

    this.visionCamera.position.set(0, PEDESTAL_HEIGHT + 1.35, -0.62);
    this.visionCamera.lookAt(0, PEDESTAL_HEIGHT + 0.15, -0.72);

    new ResizeObserver(() => this.resize()).observe(host);
    this.resize();
  }

  private addLights(): void {
    this.scene.add(new THREE.HemisphereLight(0xeeeeee, 0x0a0a0a, 0.6));
    const key = new THREE.DirectionalLight(0xffffff, 2.4);
    key.position.set(3, 6, 2.5);
    key.castShadow = true;
    key.shadow.mapSize.set(2048, 2048);
    Object.assign(key.shadow.camera, { left: -3, right: 3, top: 3, bottom: -3, near: 1, far: 15 });
    key.shadow.bias = -0.0004;
    key.shadow.normalBias = 0.01;
    key.shadow.radius = 5;
    this.scene.add(key);
    const rim = new THREE.DirectionalLight(0xfff1e6, 0.5);
    rim.position.set(-4, 2, -3);
    this.scene.add(rim);
    this.key = key;
    this.rim = rim;
  }

  private addFloor(): void {
    const floor = new THREE.Mesh(
      new THREE.PlaneGeometry(40, 40),
      new THREE.MeshStandardMaterial({ color: SHOP_FLOOR, roughness: 0.92 }),
    );
    this.floorMesh = floor;
    floor.rotation.x = -Math.PI / 2;
    floor.receiveShadow = true;
    this.scene.add(floor);

    const grid = engineeringGrid();
    grid.position.y = 0.002;
    this.scene.add(grid);
    this.grid = grid;

    const simple = simpleGrid();
    simple.position.y = 0.002;
    simple.visible = false;
    this.scene.add(simple);
    this.simpleGrid = simple;

    this.reach.position.y = 0.004;
    this.scene.add(this.reach);
  }

  /** The reach for the arm in use: a faint area, a thin edge, and the distance at the rim. */
  private layReach(): void {
    for (const child of [...this.reach.children]) {
      this.reach.remove(child);
      if (child instanceof CSS2DObject) child.element.remove();
      if (child instanceof THREE.Mesh) {
        child.geometry.dispose();
        (child.material as THREE.Material).dispose();
      }
    }
    const r = currentArm().reach;
    const area = new THREE.Mesh(
      new THREE.CircleGeometry(r, 128),
      new THREE.MeshBasicMaterial({ color: TWIN, transparent: true, opacity: 0.05, depthWrite: false }),
    );
    const edge = new THREE.Mesh(
      new THREE.RingGeometry(r - 0.004, r + 0.004, 192),
      new THREE.MeshBasicMaterial({ color: TWIN, transparent: true, opacity: 0.6, depthWrite: false }),
    );
    for (const m of [area, edge]) {
      m.rotation.x = -Math.PI / 2;
      this.reach.add(m);
    }
    const el = document.createElement("div");
    el.className = "cell-measure";
    el.textContent = `Reach ${Math.round(r * 1000)} mm`;
    const label = new CSS2DObject(el);
    const a = (-20 * Math.PI) / 180;
    label.position.set(Math.cos(a) * r, 0.01, Math.sin(a) * r);
    this.reach.add(label);
    this.reach.visible = this.showReach;
  }

  /** Reach area on or off (the toolbar's Reach button). */
  setReach(on: boolean): void {
    this.showReach = on;
    this.reach.visible = on;
  }

  /**
   * The cell's floor: a lighter plate over its stations and the arm's reach, edged with
   * yellow and black floor tape, so it reads as a cell on a shop floor.
   */
  private layFloorPlate(def: CellDefinition): void {
    const r = currentArm().reach;
    let minX = -r, maxX = r, minZ = -r, maxZ = r;
    for (const st of def.stations) {
      minX = Math.min(minX, st.center[0] - st.size[0] / 2);
      maxX = Math.max(maxX, st.center[0] + st.size[0] / 2);
      minZ = Math.min(minZ, st.center[1] - st.size[1] / 2);
      maxZ = Math.max(maxZ, st.center[1] + st.size[1] / 2);
    }
    const m = Math.max(0.2, r * 0.25);
    minX -= m;
    maxX += m;
    minZ -= m;
    maxZ += m;
    const w = maxX - minX, d = maxZ - minZ, cx = (minX + maxX) / 2, cz = (minZ + maxZ) / 2;

    const plate = new THREE.Mesh(new THREE.PlaneGeometry(w, d), new THREE.MeshStandardMaterial({ color: CELL_PLATE, roughness: 0.85 }));
    plate.rotation.x = -Math.PI / 2;
    plate.position.set(cx, FLOOR_Y + 0.001, cz);
    plate.receiveShadow = true;
    this.fixtures.add(plate);

    const tape = 0.05;
    const strip = (length: number, x: number, z: number, alongZ: boolean) => {
      const map = hazardTexture().clone();
      map.repeat.set(length / 0.1, 1);
      map.needsUpdate = true;
      const material = new THREE.MeshStandardMaterial({ map, roughness: 0.7 });
      material.userData.ownMap = true;
      const mesh = new THREE.Mesh(new THREE.PlaneGeometry(length, tape), material);
      mesh.rotation.set(-Math.PI / 2, 0, alongZ ? Math.PI / 2 : 0);
      mesh.position.set(x, FLOOR_Y + 0.003, z);
      mesh.receiveShadow = true;
      this.fixtures.add(mesh);
    };
    strip(w + tape, cx, minZ, false);
    strip(w + tape, cx, maxZ, false);
    strip(d - tape, minX, cz, true);
    strip(d - tape, maxX, cz, true);
  }

  // Effects -----------------------------------------------------------------

  /** Effects on or off, kept in this browser for the Studio and the app. */
  setEffects(on: boolean): void {
    this.effects = on;
    try {
      localStorage.setItem(EFFECTS_KEY, on ? "on" : "off");
    } catch {
      // Storage blocked: the choice lasts until the page reloads.
    }
    this.applyEffects();
  }

  /**
   * Off: no post-processing, no shadows, plain grid lines and one pixel per CSS pixel, the
   * least work a GPU (or a CPU drawing in software) can do for this scene.
   */
  private applyEffects(): void {
    const on = this.effects;
    this.renderer.setPixelRatio(on ? Math.min(window.devicePixelRatio, 2) : 1);
    this.renderer.shadowMap.enabled = on;
    this.renderer.shadowMap.needsUpdate = true;
    this.key!.castShadow = on;
    // Materials compile with or without shadow code; make them recompile for the change.
    this.scene.traverse((o) => {
      if (o instanceof THREE.Mesh) for (const m of Array.isArray(o.material) ? o.material : [o.material]) m.needsUpdate = true;
    });
    this.grid!.visible = on;
    this.simpleGrid!.visible = !on;
    if (on && !this.composer) this.composer = this.buildComposer();
    this.resize();
  }

  /** Scene, then ground-truth ambient occlusion where things meet, then tone mapping. */
  private buildComposer(): EffectComposer {
    const w = Math.max(1, this.host.clientWidth);
    const h = Math.max(1, this.host.clientHeight);
    // Multisampled, so edges stay as smooth as the plain renderer's.
    const target = new THREE.WebGLRenderTarget(w, h, { type: THREE.HalfFloatType, samples: 4 });
    const composer = new EffectComposer(this.renderer, target);
    composer.addPass(new RenderPass(this.scene, this.camera));
    const ao = new GTAOPass(this.scene, this.camera, w, h);
    ao.updateGtaoMaterial({ radius: 0.3, distanceExponent: 1.5, thickness: 1, scale: 1, samples: 16 });
    ao.updatePdMaterial({ lumaPhi: 10, depthPhi: 2, normalPhi: 3, radius: 6, rings: 2, samples: 16 });
    ao.blendIntensity = 0.75;
    composer.addPass(ao);
    composer.addPass(new OutputPass());
    return composer;
  }

  // Tool frame, step targets, tool position --------------------------------

  private buildTcpAxes(): void {
    const length = 0.08;
    const axes: [number, (m: THREE.Mesh) => void][] = [
      [0xe5484d, (m) => { m.rotation.z = -Math.PI / 2; m.position.x = length / 2; }],
      [0x46a758, (m) => { m.position.y = length / 2; }],
      [0x3e8ee9, (m) => { m.rotation.x = Math.PI / 2; m.position.z = length / 2; }],
    ];
    for (const [colour, place] of axes) {
      const m = new THREE.Mesh(
        new THREE.CylinderGeometry(0.0035, 0.0035, length, 8),
        new THREE.MeshBasicMaterial({ color: colour, depthTest: false, transparent: true }),
      );
      m.renderOrder = 10;
      place(m);
      this.tcpAxes.add(m);
    }
    this.tcpAxes.visible = false;
    this.scene.add(this.tcpAxes);
  }

  /**
   * Marks where a step ends in the cell, in the robot base frame (null clears it): a ring
   * on the spot, a point, and the step's name.
   */
  showTarget(at: [number, number, number] | null, label = ""): void {
    if (this.target) {
      this.world.remove(this.target);
      this.target.traverse((m) => {
        if (m instanceof CSS2DObject) m.element.remove();
        if (m instanceof THREE.Mesh) {
          m.geometry.dispose();
          (m.material as THREE.Material).dispose();
        }
      });
      this.target = null;
    }
    if (!at) return;
    const group = new THREE.Group();
    group.position.set(...at);
    const ring = new THREE.Mesh(
      new THREE.RingGeometry(0.045, 0.055, 48),
      new THREE.MeshBasicMaterial({ color: TWIN, transparent: true, opacity: 0.9, side: THREE.DoubleSide, depthTest: false }),
    );
    ring.rotation.x = -Math.PI / 2;
    ring.renderOrder = 9;
    const point = new THREE.Mesh(
      new THREE.SphereGeometry(0.008, 16, 12),
      new THREE.MeshBasicMaterial({ color: TWIN, depthTest: false }),
    );
    point.renderOrder = 9;
    group.add(ring, point);
    if (label) {
      const el = document.createElement("div");
      el.className = "cell-label cell-label--target";
      el.textContent = label;
      group.add(new CSS2DObject(el));
    }
    this.target = group;
    this.world.add(group);
  }

  /** The tool tip in the controller's base frame, mm (as urscript.ts writes poses). */
  tcpBase(): [number, number, number] {
    const p = this.world.worldToLocal(this.robot.tip.getWorldPosition(new THREE.Vector3()));
    return [-p.x * 1000, p.z * 1000, p.y * 1000];
  }

  // Camera views ------------------------------------------------------------

  /** Moves the camera to a standard view: Iso is this arm's own framing. */
  view(name: CameraView): void {
    const { pos: home, target } = this.home;
    const dist = home.distanceTo(target);
    const t = target.clone();
    const pos =
      name === "iso"
        ? home.clone()
        : name === "top"
          ? t.clone().add(new THREE.Vector3(0, dist * 1.1, 0.001))
          : name === "front"
            ? t.clone().add(new THREE.Vector3(0, dist * 0.3, dist))
            : t.clone().add(new THREE.Vector3(dist, dist * 0.3, 0));
    this.following = false;
    this.flight = { pos, target: t };
  }

  /** The corner axes: X red, Y green, Z blue, in the controller's base frame. */
  private buildGizmo(): void {
    // Studio (x, y up, z) to base frame: X = -x, Y = z, Z = y (urscript.ts toBase).
    const axes: [THREE.Vector3, number, string][] = [
      [new THREE.Vector3(-1, 0, 0), 0xe5484d, "X"],
      [new THREE.Vector3(0, 0, 1), 0x46a758, "Y"],
      [new THREE.Vector3(0, 1, 0), 0x3e8ee9, "Z"],
    ];
    const up = new THREE.Vector3(0, 1, 0);
    for (const [dir, colour, name] of axes) {
      const material = new THREE.MeshBasicMaterial({ color: colour, depthTest: false });
      const shaft = new THREE.Mesh(new THREE.CylinderGeometry(0.045, 0.045, 1, 12), material);
      shaft.quaternion.setFromUnitVectors(up, dir);
      shaft.position.copy(dir).multiplyScalar(0.5);
      this.gizmoScene.add(shaft);
      const letter = new THREE.Sprite(new THREE.SpriteMaterial({ map: letterTexture(name, colour), depthTest: false }));
      letter.position.copy(dir).multiplyScalar(1.35);
      letter.scale.setScalar(0.55);
      this.gizmoScene.add(letter);
    }
  }

  /** Draws the corner axes over the top-right of the view, turning with the camera. */
  private renderGizmo(): void {
    if (this.photographing) return;
    const size = 84;
    const margin = 12;
    const { clientWidth: W, clientHeight: H } = this.host;
    if (W < 360) return;
    this.gizmoCamera.position.copy(this.camera.position).sub(this.controls.target).setLength(4);
    this.gizmoCamera.up.copy(this.camera.up);
    this.gizmoCamera.lookAt(0, 0, 0);
    this.renderer.autoClear = false;
    this.renderer.setScissorTest(true);
    this.renderer.setScissor(W - size - margin, H - size - margin, size, size);
    this.renderer.setViewport(W - size - margin, H - size - margin, size, size);
    this.renderer.clearDepth();
    this.renderer.render(this.gizmoScene, this.gizmoCamera);
    this.renderer.setScissorTest(false);
    this.renderer.setViewport(0, 0, W, H);
    this.renderer.autoClear = true;
  }

  private add(mesh: THREE.Mesh, x: number, y: number, z: number): THREE.Mesh {
    mesh.position.set(x, y, z);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    this.fixtures.add(mesh);
    return mesh;
  }

  /** Switches to another cell: its stations, labels and starting objects. */
  setCell(def: CellDefinition, state: CellState): void {
    loadCell(def);
    // The gripper can differ per cell on the same arm, and it is part of the robot's model.
    if (currentArm().model !== this.robot.arm.model || this.robot.arm.gripper.kind !== currentArm().gripper.kind) this.swapArm();
    this.buildCell(def);
    this.layReach();
    this.layZones();
    this.syncObjects(state);
  }

  /** The copyright line some arms' meshes must be shown with (arms.ts `notice`). */
  private showNotice(): void {
    this.noticeEl.textContent = this.robot.arm.notice ?? "";
    this.noticeEl.hidden = !this.robot.arm.notice;
  }

  /** Puts the arm in use on the pedestal and frames it: a UR3e cell is a bench, not a room. */
  private swapArm(): void {
    // An arm still loading from an earlier swap is dropped; the one on screen stays until the new one is ready.
    if (this.robot !== this.shownRobot) this.world.remove(this.robot.root);
    const next = new RobotModel(currentArm());
    this.robot = next;
    next.root.visible = false;
    this.world.add(next.root);
    const show = () => {
      if (this.robot !== next) return; // a later swap took over
      this.world.remove(this.shownRobot.root);
      this.shownRobot = next;
      next.root.visible = true;
    };
    void next.ready.then(show, show);
    this.showNotice();
    // Reach 0.5 (UR3e) and 1.3 (UR10e) are the two framings drawn by hand; others lie on the line between.
    const t = (currentArm().reach - 0.5) / 0.8;
    const lerp = (a: number, b: number) => a + (b - a) * t;
    this.controls.minDistance = lerp(0.7, 1.8);
    this.home = {
      pos: new THREE.Vector3(lerp(1.05, 2.6), lerp(1.15, 2.45), lerp(1.3, 3.2)),
      target: new THREE.Vector3(0, lerp(0.45, 0.4), 0),
    };
    this.flight = null;
    this.controls.target.copy(this.home.target);
    this.camera.position.copy(this.home.pos);
    this.controls.update();
  }

  private buildCell(def: CellDefinition): void {
    for (const child of [...this.fixtures.children]) {
      this.fixtures.remove(child);
      child.traverse((m) => {
        if (m instanceof CSS2DObject) m.element.remove();
        // Meshes cloned from a loaded model share its geometry and materials: keep those.
        if (m instanceof THREE.Mesh && !m.userData.shared) {
          m.geometry.dispose();
          for (const mat of Array.isArray(m.material) ? m.material : [m.material]) {
            if (mat.userData.ownMap) {
              (mat as THREE.MeshStandardMaterial).map?.dispose();
              (mat as THREE.MeshStandardMaterial).normalMap?.dispose();
            }
            mat.dispose();
          }
        }
        if (m instanceof THREE.Light) m.dispose();
      });
    }
    this.machines.clear();
    this.layFloorPlate(def);
    // Base pedestal, in every cell.
    const graphite = new THREE.MeshStandardMaterial({ color: 0x3a3e45, roughness: 0.55, metalness: 0.3 });
    const mount = currentArm().pedestal / 2;
    this.add(new THREE.Mesh(new THREE.CylinderGeometry(mount * 0.9, mount * 1.1, PEDESTAL_HEIGHT, 48), graphite), 0, -PEDESTAL_HEIGHT / 2, 0);
    if (def.demo) {
      this.addFixtures();
      this.addMachine("cnc", { cx: CNC.center[0], cz: CNC.center[1], w: CNC.size[0], d: CNC.size[1], bed: -0.1, wallTop: CNC.wallTop });
      return;
    }
    for (const st of def.stations) this.addStation(st);
  }

  /** Plain, readable versions of each station kind for custom cells. */
  private addStation(st: StationDef): void {
    const [cx, cz] = st.center;
    const [w, d] = st.size;
    const top = st.surface;
    const rise = Math.max(0.02, top - FLOOR_Y);

    if (st.kind === "conveyor") {
      const belt = new THREE.MeshStandardMaterial({ map: this.beltTexture, roughness: 0.85 });
      this.fixtures.add(conveyor({ x0: cx - w / 2, x1: cx + w / 2, cz, width: d, top, floorY: FLOOR_Y, belt, driveSide: cz >= 0 ? 1 : -1 }));
    } else if (st.kind === "pallet") {
      this.fixtures.add(euroPallet(cx, cz, w, d, top, FLOOR_Y));
    } else if (st.kind === "bin") {
      // Shallow bins are stacking crates; deep ones are storage containers.
      const wallTop = stationWallTop(st);
      this.addBin(wallTop - FLOOR_Y < 0.3 ? "tote" : "container", cx, cz, w, d, rise, wallTop);
    } else if (st.kind === "table") {
      this.fixtures.add(fixtureTable(cx, cz, w, d, top, FLOOR_Y));
    } else if (st.kind === "machine") {
      this.addMachine(st.id, { cx, cz, w, d, bed: top, wallTop: stationWallTop(st) });
    }

    // Slot markers, so people can see where things will go.
    const marker = new THREE.MeshBasicMaterial({ color: TWIN, transparent: true, opacity: 0.35 });
    for (const [x, z] of stationSlots(st)) {
      const ring = new THREE.Mesh(new THREE.RingGeometry(0.035, 0.045, 32), marker);
      ring.rotation.x = -Math.PI / 2;
      ring.position.set(x, top + 0.004, z);
      this.fixtures.add(ring);
    }
    const el = document.createElement("div");
    el.className = "cell-label";
    el.textContent = st.label;
    const label = new CSS2DObject(el);
    label.position.set(cx, Math.max(top, st.kind === "bin" || st.kind === "machine" ? stationWallTop(st) : top) + 0.005, cz + d / 2 - 0.02);
    this.fixtures.add(label);
    if (st.source) {
      // An endless supply: say what it keeps producing, next to the name.
      const supply = tag(`∞ ${st.source.kind}`, "info");
      supply.position.set(label.position.x + 0.2, label.position.y, label.position.z);
      this.fixtures.add(supply);
    }

  }

  /**
   * A bin from a downloaded model, fitted to the station's footprint and wall height. Plain
   * walls stand in until the model has loaded (or if it can't be).
   */
  private addBin(name: "bin" | "tote" | "container", cx: number, cz: number, w: number, d: number, floorRise: number, wallTop: number): void {
    const wallH = wallTop - FLOOR_Y;
    const holder = new THREE.Group();
    const stand = new THREE.Group();
    const mat = new THREE.MeshStandardMaterial({ color: 0x53575d, roughness: 0.5, metalness: 0.2 });
    const slab = (sw: number, sh: number, sd: number) => new THREE.Mesh(new THREE.BoxGeometry(sw, sh, sd), mat);
    const place = (m: THREE.Mesh, x: number, y: number, z: number) => {
      m.position.set(x, y, z);
      m.castShadow = m.receiveShadow = true;
      stand.add(m);
    };
    place(slab(w, floorRise, d), cx, FLOOR_Y + floorRise / 2, cz);
    for (const side of [-1, 1]) {
      place(slab(w, wallH, 0.03), cx, FLOOR_Y + wallH / 2, cz + side * (d / 2 - 0.015));
      place(slab(0.03, wallH, d), cx + side * (w / 2 - 0.015), FLOOR_Y + wallH / 2, cz);
    }
    holder.add(stand);
    this.fixtures.add(holder);
    void this.model(name).then((template) => {
      // Gone already (the cell was rebuilt), or no model: keep the plain walls.
      if (!template || !holder.parent) return;
      // Each model's long side runs along one axis; turn it to lie along the station's.
      const long = new THREE.Box3().setFromObject(template).getSize(new THREE.Vector3());
      const alongX = long.x >= long.z;
      const turn = alongX === w >= d ? 0 : Math.PI / 2;
      const fitted = fit(template.clone(), { w, h: wallH, d }, turn);
      fitted.position.set(cx, FLOOR_Y + wallH / 2, cz);
      fitted.traverse((m) => {
        if (m instanceof THREE.Mesh) {
          m.userData.shared = true;
          m.castShadow = m.receiveShadow = true;
        }
      });
      holder.remove(stand);
      stand.traverse((m) => {
        if (m instanceof THREE.Mesh) m.geometry.dispose();
      });
      mat.dispose();
      holder.add(fitted);
    });
  }

  /** A model from public/models, loaded once. Lids are left off: these are open bins. */
  private model(name: string): Promise<THREE.Object3D | null> {
    let p = this.models.get(name);
    if (!p) {
      p = new GLTFLoader()
        .loadAsync(`/models/${name}.glb`)
        .then((g) => {
          const lids: THREE.Object3D[] = [];
          g.scene.traverse((o) => {
            if (/lid/i.test(o.name)) lids.push(o);
          });
          for (const lid of lids) lid.removeFromParent();
          return g.scene as THREE.Object3D;
        })
        .catch(() => null);
      this.models.set(name, p);
    }
    return p;
  }

  private addFixtures(): void {
    const finish = kit();
    const graphite = finish.dark;
    const rail = finish.alu;
    const belt = new THREE.MeshStandardMaterial({ map: this.beltTexture, roughness: 0.85 });
    const add = this.add.bind(this);
    const slab = (w: number, h: number, d: number, m: THREE.Material) => new THREE.Mesh(new THREE.BoxGeometry(w, h, d), m);

    // Conveyor: body, belt and side rails, with the vision camera on a gantry
    const conveyorTop = 0.15;
    const { x0, x1, z: cz, hood } = CONVEYOR;
    // Drive on the far side, away from the arm
    this.fixtures.add(conveyor({ x0, x1, cz, width: 0.46, top: conveyorTop, floorY: FLOOR_Y, belt, driveSide: -1 }));
    // Infeed hood with a strip curtain: new boxes come out of here.
    const hoodH = 0.37;
    for (const side of [-1, 1]) add(slab(hood, hoodH, 0.03, graphite), x1 - hood / 2, conveyorTop + hoodH / 2, cz + side * 0.245);
    add(slab(hood, 0.03, 0.52, graphite), x1 - hood / 2, conveyorTop + hoodH + 0.015, cz);
    add(slab(0.03, hoodH, 0.52, graphite), x1 + 0.015, conveyorTop + hoodH / 2, cz);
    const curtain = new THREE.MeshStandardMaterial({ color: 0x30343a, roughness: 0.4, metalness: 0.1, transparent: true, opacity: 0.85 });
    for (let i = 0; i < 6; i++) add(slab(0.008, hoodH - 0.02, 0.075, curtain), x1 - hood, conveyorTop + hoodH / 2, cz - 0.19 + i * 0.076);
    const signal = new THREE.MeshStandardMaterial({ color: 0xf26a1b, roughness: 0.5 });
    add(slab(0.012, 0.04, 0.52, signal), x1 - hood - 0.006, conveyorTop + hoodH, cz);
    for (const side of [-1, 1]) add(rbox(0.04, 0.62, 0.04, 0.004, rail), 1.02 * side, conveyorTop + 0.31, -0.93);
    add(rbox(2.08, 0.04, 0.04, 0.004, rail), 0, conveyorTop + 0.62, -0.93);
    const camera = add(slab(0.12, 0.07, 0.09, graphite), 0, conveyorTop + 0.57, -0.93);
    const lens = new THREE.Mesh(
      new THREE.CylinderGeometry(0.022, 0.022, 0.02, 24),
      new THREE.MeshStandardMaterial({ color: 0x1d2a35, emissive: 0x3e8ee9, emissiveIntensity: 0.35, roughness: 0.15, metalness: 0.4 }),
    );
    lens.position.set(0, -0.04, 0.02);
    camera.add(lens);

    // Pallets: Euro pallets fitted to the stations, their tops at -0.45
    for (const x of [0.72, -0.72]) {
      const [w, d] = PALLET_SIZE;
      this.fixtures.add(euroPallet(x, 0.36, w, d, -0.45, FLOOR_Y));
    }

    // Reject bin: an industrial plastic container
    const [bx, bz] = BIN.center;
    const [bw, bd] = BIN.size;
    this.addBin("bin", bx, bz, bw, bd, 0.07, BIN.wallTop);

    // Parts table with a nest for each billet
    const [tx, tz] = PARTS_TABLE.center;
    const [tw, td] = PARTS_TABLE.size;
    const tableTop = -0.15;
    this.fixtures.add(fixtureTable(tx, tz, tw, td, tableTop, FLOOR_Y));
    const nest = new THREE.MeshStandardMaterial({ color: 0x0e1116, roughness: 0.8 });
    for (const [x, z] of LOCATIONS.find((l) => l.id === "parts_table")!.slotXZ) {
      const ring = new THREE.Mesh(new THREE.CylinderGeometry(0.055, 0.055, 0.006, 32), nest);
      ring.position.set(x, tableTop + 0.003, z);
      ring.receiveShadow = true;
      this.fixtures.add(ring);
    }

    for (const loc of LOCATIONS) {
      const el = document.createElement("div");
      el.className = "cell-label";
      el.textContent = loc.label;
      const label = new CSS2DObject(el);
      const xs = loc.slotXZ.map(([x]) => x);
      const zs = loc.slotXZ.map(([, z]) => z);
      const cx = (Math.min(...xs) + Math.max(...xs)) / 2;
      const cz = (Math.min(...zs) + Math.max(...zs)) / 2;
      const at: Record<string, [number, number, number]> = {
        conveyor: [cx, conveyorTop + 0.02, cz + 0.22],
        parts_table: [cx + 0.12, loc.surface + 0.005, cz + 0.2],
        cnc: [cx - 0.12, 0.38, cz],
      };
      label.position.set(...(at[loc.id] ?? [cx, loc.surface + 0.005, cz + 0.3]));
      this.fixtures.add(label);
    }
  }

  private addMachine(id: string, at: { cx: number; cz: number; w: number; d: number; bed: number; wallTop: number }): void {
    const finish = kit();
    // Light grey body, anthracite frame and plinth, brushed steel for the table and spindle.
    const body = finish.paint;
    const trim = finish.steel;
    const frame = finish.dark;
    const glass = new THREE.MeshStandardMaterial({
      color: 0x9fb4c8,
      roughness: 0.1,
      metalness: 0.2,
      transparent: true,
      opacity: 0.22,
      depthWrite: false,
    });
    const { cx, cz, w, d, bed, wallTop } = at;
    // Vise, column and spindle are drawn for cell 1's 0.56 m machine and scale with smaller ones.
    const k = Math.min(1, w / 0.56);
    const add = this.add.bind(this);
    const slab = (sw: number, sh: number, sd: number, m: THREE.Material) => new THREE.Mesh(new THREE.BoxGeometry(sw, sh, sd), m);

    // Plinth, cabinet with a front door and side vents, and a T-slot table
    const plinth = 0.06;
    add(rbox(w - 0.03, plinth, d - 0.03, 0.006, frame), cx, FLOOR_Y + plinth / 2, cz);
    const cabH = bed - FLOOR_Y - plinth;
    add(rbox(w, cabH, d, 0.012, body), cx, FLOOR_Y + plinth + cabH / 2, cz);
    const front = cz + d / 2 + 0.0015;
    for (const sx of [-0.4, 0.4]) add(slab(0.004, cabH * 0.78, 0.004, frame), cx + sx * w, FLOOR_Y + plinth + cabH / 2, front);
    add(rbox(0.014, cabH * 0.35, 0.022, 0.005, trim), cx + 0.3 * w, FLOOR_Y + plinth + cabH * 0.55, front + 0.01);
    for (let i = 0; i < 5; i++) add(slab(0.004, 0.008, d * 0.4, frame), cx + w / 2 + 0.0015, FLOOR_Y + plinth + cabH * 0.25 + i * 0.022, cz);
    add(slab(w - 0.06, 0.02, d - 0.06, trim), cx, bed - 0.01, cz);
    for (const tz of [-0.12, 0, 0.12]) add(slab(w - 0.07, 0.004, 0.012, frame), cx, bed + 0.0005, cz + tz * (d - 0.06));
    // Vise: two jaws around the part
    for (const side of [-1, 1]) add(slab(0.16 * k, 0.05 * k, 0.03 * k, trim), cx, bed + 0.025 * k, cz + side * 0.07 * k);

    // Glass guarding with a steel frame
    const wallH = wallTop - bed;
    const wy = bed + wallH / 2;
    for (const side of [-1, 1]) {
      const a = add(slab(w, wallH, 0.012, glass), cx, wy, cz + side * (d / 2 - 0.006));
      const b = add(slab(0.012, wallH, d, glass), cx + side * (w / 2 - 0.006), wy, cz);
      a.castShadow = b.castShadow = false;
    }
    for (const [sx, sz] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) {
      add(rbox(0.026, wallH, 0.026, 0.004, frame), cx + sx * (w / 2 - 0.012), wy, cz + sz * (d / 2 - 0.012));
    }
    // Top frame around the opening the roof hatch slides over
    for (const side of [-1, 1]) {
      add(rbox(w, 0.02, 0.026, 0.004, frame), cx, wallTop - 0.01, cz + side * (d / 2 - 0.012));
      add(rbox(0.026, 0.02, d, 0.004, frame), cx + side * (w / 2 - 0.012), wallTop - 0.01, cz);
    }

    // Column and spindle head at the back of the machine
    // All four boxes come from machineParts(), the same ones the arm collides with.
    const parts = machineParts(at);
    const size = (b: Aabb) => [b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2]] as const;
    const centre = (b: Aabb) => [(b.min[0] + b.max[0]) / 2, (b.min[1] + b.max[1]) / 2, (b.min[2] + b.max[2]) / 2] as const;
    const [colW, colH, colD] = size(parts.column);
    add(rbox(colW, colH, colD, 0.01, body), ...centre(parts.column));
    // Parked high and to the back so the gripper can drop straight into the vise. The head
    // shrinks with the machine but the gripper doesn't, so its front stays 70 mm behind the vise.
    const [headW, headH, headD] = size(parts.head);
    const headC = centre(parts.head);
    const arm = add(rbox(headW, headH, headD, 0.01, body), ...headC);
    const [spW, spH] = size(parts.spindle);
    const spC = centre(parts.spindle);
    const spindle = new THREE.Mesh(new THREE.CylinderGeometry(spW / 2, (spW / 2) * (2 / 3), spH, 24), trim);
    spindle.position.set(spC[0] - headC[0], spC[1] - headC[1], spC[2] - headC[2]);
    arm.add(spindle);

    // Sliding roof hatch: open while the arm loads, shut while cutting
    const hatch = add(slab(w, 0.012, d, glass), cx, wallTop + 0.006, cz);
    hatch.castShadow = false;

    // Status beacon on a base atop the front corner post, sized to the machine, and the glow of the cut
    // The light box holds base (bottom quarter) and lamp together; its height is 0.08·s.
    const [lx, , lz] = centre(parts.light);
    const lightBottom = parts.light.min[1];
    const s = (parts.light.max[1] - lightBottom) / 0.08;
    add(new THREE.Mesh(new THREE.CylinderGeometry(0.02 * s, 0.022 * s, 0.02 * s, 20), trim), lx, lightBottom + 0.01 * s, lz);
    const beacon = new THREE.MeshStandardMaterial({ color: 0xffffff, emissive: 0xffffff, emissiveIntensity: 0.8 });
    add(new THREE.Mesh(new THREE.CylinderGeometry(0.018 * s, 0.018 * s, 0.06 * s, 20), beacon), lx, lightBottom + 0.05 * s, lz);
    // Control pendant on a swing arm, on the far side from the robot
    const side = cx <= 0 ? -1 : 1;
    const px = cx + side * (w / 2 + 0.05);
    const py = bed + 0.12 * k + 0.05;
    const pz = cz + d * 0.2;
    add(rbox(0.03, 0.03, 0.12, 0.004, frame), cx + side * (w / 2 + 0.015), py, pz - 0.06);
    const pendant = add(rbox(0.04, 0.16 * Math.max(0.7, k), 0.13 * Math.max(0.7, k), 0.008, frame), px, py, pz);
    const screen = new THREE.Mesh(
      new THREE.PlaneGeometry(0.1 * Math.max(0.7, k), 0.07 * Math.max(0.7, k)),
      new THREE.MeshStandardMaterial({ color: 0x0f1a24, emissive: 0x2a4a66, emissiveIntensity: 0.5, roughness: 0.2 }),
    );
    screen.rotation.y = side * Math.PI / 2;
    screen.position.set(side * 0.021, 0.025 * Math.max(0.7, k), 0);
    pendant.add(screen);

    const cutLight = new THREE.PointLight(0xffb27a, 0, 0.9, 2);
    cutLight.position.set(cx, bed + 0.12, cz);
    this.fixtures.add(cutLight);
    this.machines.set(id, { hatch, spindle, beacon, cutLight, at: { x: cx, w, k } });
    this.setMachine(1, 0, 0, id);
  }

  /** hatch: 1 open, 0 shut. spindle: 1 while cutting. With a station id it drives that machine, else all of them. */
  setMachine(hatch: number, spindle: number, time: number, station?: string): void {
    const rigs = station === undefined ? [...this.machines.values()] : [this.machines.get(station)];
    for (const rig of rigs) {
      if (!rig) continue;
      const { x: cx, w, k } = rig.at;
      rig.hatch.position.x = cx - hatch * (w - 0.04);
      rig.spindle.position.y = (-0.13 - spindle * 0.1) * k;
      rig.spindle.rotation.y = time * 40 * spindle;
      const colour = spindle ? 0xf26a1b : 0xffffff;
      rig.beacon.color.setHex(colour);
      rig.beacon.emissive.setHex(colour);
      rig.cutLight.intensity = spindle ? 1.4 + Math.sin(time * 37) * 0.5 : 0;
    }
  }

  /** Real lighting from a machine-shop HDRI, and textured boxes and crate. */
  private async loadAssets(): Promise<void> {
    new HDRLoader().load("/models/shop.hdr", (tex) => {
      tex.mapping = THREE.EquirectangularReflectionMapping;
      this.scene.environment = this.pmrem.fromEquirectangular(tex).texture;
      this.scene.environmentIntensity = 0.6;
      tex.dispose();
    });
    const loader = new GLTFLoader();
    const get = (name: string) =>
      loader
        .loadAsync(`/models/${name}.glb`)
        .then((g) => g.scene)
        .catch(() => null);
    const [box, crate] = await Promise.all(["box", "crate"].map(get));
    // Fit the templates to the collision sizes the planner uses.
    if (box) this.templates.box = fit(box, KINDS.box, Math.PI / 2);
    if (crate) this.templates.crate = fit(crate, KINDS.crate, 0);
    for (const mesh of this.meshes.values()) {
      this.world.remove(mesh);
      mesh.traverse((m) => {
        if (m instanceof CSS2DObject) m.element.remove();
      });
    }
    this.meshes.clear();
    this.finishedParts.clear();
    if (this.lastState) this.syncObjects(this.lastState);

  }

  private makeObject(o: ObjectState): THREE.Object3D {
    // A kind the cell no longer defines is drawn as a box rather than failing.
    const k = KINDS[o.kind] ?? KINDS.box;
    const template = o.kind === "box" ? this.templates.box : o.kind === "crate" ? this.templates.crate : undefined;
    if (template) {
      const group = template.clone();
      group.userData.kind = o.kind;
      if (o.kind === "box") {
        // Coloured packing tape over the lid and down both ends, and a printed label on each
        // side, keep the box's colour readable the way a real line marks it.
        const name = o.color ?? "red";
        const tape = new THREE.MeshStandardMaterial({ color: BOX_COLORS[name], roughness: 0.32, metalness: 0.05 });
        const lid = new THREE.Mesh(new THREE.BoxGeometry(0.05, 0.0015, k.d + 0.003), tape);
        lid.position.y = k.h / 2 + 0.0008;
        group.add(lid);
        for (const end of [-1, 1]) {
          const strip = new THREE.Mesh(new THREE.BoxGeometry(0.05, k.h * 0.32, 0.0015), tape);
          strip.position.set(0, k.h / 2 - k.h * 0.16, end * (k.d / 2 + 0.0008));
          group.add(strip);
        }
        const print = new THREE.MeshStandardMaterial({ map: boxLabel(name, BOX_COLORS[name]), roughness: 0.6 });
        for (const end of [-1, 1]) {
          const label = new THREE.Mesh(new THREE.PlaneGeometry(0.1, 0.069), print);
          label.position.set(end * (k.w / 2 + 0.0012), 0.0, end * 0.03);
          label.rotation.y = end * Math.PI / 2;
          group.add(label);
        }
        if (o.fragile || o.damaged) {
          const t = tag(o.fragile ? "Fragile" : "Damaged", o.fragile ? "warn" : "bad");
          t.position.y = k.h / 2 + 0.005;
          group.add(t);
        }
        if (o.damaged) {
          const dent = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.06, 0.06), new THREE.MeshStandardMaterial({ color: 0x5a4632, roughness: 1 }));
          dent.position.set(k.w / 2 - 0.035, k.h / 2 - 0.025, k.d / 2 - 0.025);
          dent.rotation.set(0.4, 0.3, 0.2);
          group.add(dent);
        }
      } else {
        const t = tag("14 kg", "info");
        t.position.y = k.h / 2 + 0.005;
        group.add(t);
      }
      group.traverse((m) => {
        m.castShadow = true;
        m.receiveShadow = true;
      });
      return group;
    }
    let mesh: THREE.Mesh;
    if (o.kind !== "box" && o.kind !== "crate") {
      // Billets and any part kind a cell defines. Bare metal unless the part has a colour of its own.
      const tint = k.tint ? new THREE.Color(k.tint) : o.color ? new THREE.Color(BOX_COLORS[o.color]) : null;
      const raw = tint ? new THREE.MeshStandardMaterial({ color: tint, roughness: 0.55, metalness: 0.1 }) : RAW;
      const turned = k.shape === "cylinder";
      mesh = new THREE.Mesh(turned ? new THREE.CylinderGeometry(k.w / 2, k.w / 2, k.h, 32) : new THREE.BoxGeometry(k.w, k.h, k.d), raw);
      // sync swaps between these two as the part is machined
      mesh.userData.raw = raw;
      if (turned) {
        const band = new THREE.Mesh(new THREE.CylinderGeometry(k.w / 2 + 0.002, k.w / 2 + 0.002, 0.018, 32), ANODISED);
        band.position.y = k.h * 0.18;
        band.visible = false;
        mesh.add(band);
        this.finishedParts.set(o.id, band);
      }
      if (o.fragile || o.damaged) {
        const t = tag(o.fragile ? "Fragile" : "Damaged", o.fragile ? "warn" : "bad");
        t.position.y = k.h / 2 + 0.005;
        mesh.add(t);
      }
    } else if (o.kind === "crate") {
      mesh = new THREE.Mesh(
        new THREE.BoxGeometry(k.w, k.h, k.d),
        new THREE.MeshStandardMaterial({ color: 0x5b6472, roughness: 0.55, metalness: 0.5 }),
      );
      const slats = new THREE.MeshStandardMaterial({ color: 0x43474d, roughness: 0.4, metalness: 0.7 });
      for (const y of [-0.05, 0.05]) {
        const s = new THREE.Mesh(new THREE.BoxGeometry(k.w + 0.006, 0.02, k.d + 0.006), slats);
        s.position.y = y;
        mesh.add(s);
      }
      const t = tag("14 kg", "info");
      t.position.y = k.h / 2 + 0.005;
      mesh.add(t);
    } else {
      mesh = new THREE.Mesh(
        new THREE.BoxGeometry(k.w, k.h, k.d),
        new THREE.MeshStandardMaterial({ color: BOX_COLORS[o.color ?? "red"], roughness: 0.72 }),
      );
      const tape = new THREE.Mesh(
        new THREE.BoxGeometry(k.w + 0.002, 0.004, 0.05),
        new THREE.MeshStandardMaterial({ color: 0xf3f1ec, roughness: 0.6, transparent: true, opacity: 0.55 }),
      );
      tape.position.y = k.h / 2;
      mesh.add(tape);
      if (o.fragile || o.damaged) {
        const t = tag(o.fragile ? "Fragile" : "Damaged", o.fragile ? "warn" : "bad");
        t.position.y = k.h / 2 + 0.005;
        mesh.add(t);
      }
      if (o.damaged) {
        // A crushed corner
        const dent = new THREE.Mesh(
          new THREE.BoxGeometry(0.08, 0.06, 0.06),
          new THREE.MeshStandardMaterial({ color: 0x1b3b75, roughness: 0.9 }),
        );
        dent.position.set(k.w / 2 - 0.035, k.h / 2 - 0.025, k.d / 2 - 0.025);
        dent.rotation.set(0.4, 0.3, 0.2);
        mesh.add(dent);
      }
    }
    mesh.userData.kind = o.kind;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    return mesh;
  }

  /** Takes an object's mesh out of the scene, with its labels. */
  private dropMesh(id: string, mesh: THREE.Object3D): void {
    this.world.remove(mesh);
    mesh.traverse((m) => {
      if (m instanceof CSS2DObject) m.element.remove();
    });
    this.meshes.delete(id);
    this.finishedParts.delete(id);
  }

  /** Makes the object meshes match a cell state, adding and removing as needed. */
  syncObjects(state: CellState): void {
    this.lastState = state;
    for (const [id, mesh] of this.meshes) {
      if (state.objects.has(id)) continue;
      this.dropMesh(id, mesh);
    }
    for (const o of state.objects.values()) {
      let mesh = this.meshes.get(o.id);
      // The same id can come back as another kind when the cell is edited.
      if (mesh && mesh.userData.kind !== o.kind) {
        this.dropMesh(o.id, mesh);
        mesh = undefined;
      }
      if (!mesh) {
        mesh = this.makeObject(o);
        this.meshes.set(o.id, mesh);
        this.world.add(mesh);
      }
      mesh.position.set(...state.centre(o.id));
      if (o.location === "floor" && o.pose) mesh.quaternion.set(o.pose[3], o.pose[4], o.pose[5], o.pose[6]);
      else if (o.turn) mesh.quaternion.set(...o.turn);
      else mesh.rotation.set(0, o.yaw ?? 0, 0);
      if (onBelt(o) && this.arrivals.has(o.id)) this.applyRide(o.id, mesh);
      else {
        this.arrivals.delete(o.id);
        mesh.visible = true;
      }
      if (o.kind !== "box" && o.kind !== "crate") {
        const band = this.finishedParts.get(o.id);
        if (band) band.visible = Boolean(o.finished);
        (mesh as THREE.Mesh).material = o.finished ? MACHINED : (mesh.userData.raw as THREE.Material);
      }
    }
  }

  /** Puts a riding box where the belt has carried it; it waits inside the hood until its turn. */
  private applyRide(id: string, mesh: THREE.Object3D): void {
    const r = this.arrivals.get(id)!;
    const travel = this.beltPos - r.s0 - r.lead;
    mesh.visible = travel >= 0;
    mesh.position.x = Math.max(r.toX, r.fromX - Math.max(0, travel));
    if (r.fromX - travel <= r.toX) this.arrivals.delete(id);
  }

  placeObjectQ(id: string, position: [number, number, number], q: [number, number, number, number]): void {
    const mesh = this.meshes.get(id);
    if (!mesh) return;
    // The arm has taken it off the belt.
    this.arrivals.delete(id);
    mesh.visible = true;
    mesh.position.set(...position);
    mesh.quaternion.set(...q);
  }

  placeObject(id: string, position: [number, number, number], yaw = 0, pitch = 0): void {
    const mesh = this.meshes.get(id);
    if (!mesh) return;
    this.arrivals.delete(id);
    mesh.visible = true;
    mesh.position.set(...position);
    mesh.rotation.set(pitch, yaw, pitch * 0.3);
  }

  setRobot(joints: Joints, gripper: number): void {
    this.robot.setJoints(joints);
    this.robot.setGripper(gripper);
  }

  showPath(points: [number, number, number][] | null): void {
    if (this.path) {
      this.world.remove(this.path);
      this.path.geometry.dispose();
      this.path = null;
    }
    if (!points || points.length < 2) return;
    const geometry = new THREE.BufferGeometry().setFromPoints(points.map(([x, y, z]) => new THREE.Vector3(x, y, z)));
    this.path = new THREE.Line(
      geometry,
      new THREE.LineBasicMaterial({ color: TWIN, transparent: true, opacity: 0.5 }),
    );
    this.world.add(this.path);
  }

  /** The path the tool actually took, as a bright bead in the robot base frame; null clears it. */
  showTrace(points: [number, number, number][] | null): void {
    if (this.trace) {
      this.world.remove(this.trace);
      this.trace.geometry.dispose();
      (this.trace.material as THREE.Material).dispose();
      this.trace = null;
    }
    if (!points || points.length < 2) return;
    // Lines are one pixel wide in WebGL, so the bead is a thin tube, lifted a little clear of showPath's line.
    // Tension 0 keeps the corners of a traced rectangle square.
    const curve = new THREE.CatmullRomCurve3(points.map(([x, y, z]) => new THREE.Vector3(x, y + 0.004, z)), false, "catmullrom", 0);
    const geometry = new THREE.TubeGeometry(curve, Math.min(2048, points.length * 2), 0.003, 6, false);
    this.trace = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({ color: TWIN }));
    this.world.add(this.trace);
  }

  /** Boxes ride the belt from where they were to their new slot, new ones leaving the hood in turn. */
  arrive(rides: { id: string; fromX: number; toX: number; lead?: number }[], speed: number): void {
    for (const r of rides) this.arrivals.set(r.id, { s0: this.beltPos, fromX: r.fromX, toX: r.toX, lead: r.lead ?? 0 });
    this.rideSpeed = speed;
  }

  /** Belt surface speed in m/s (0 stops it). */
  setBelt(speed: number): void {
    this.beltSpeed = speed;
  }

  /** Follow the gripper while a program plays, unless the viewer has taken the camera. */
  startFollow(): void {
    this.controls.autoRotate = false;
    this.following = this.follow;
  }

  stopFollow(): void {
    this.following = false;
  }

  // Person and safety zones ------------------------------------------------

  private addPerson(): void {
    const vest = new THREE.MeshStandardMaterial({ color: 0xf2c230, roughness: 0.6 });
    const dark = new THREE.MeshStandardMaterial({ color: 0x2a313c, roughness: 0.7 });
    const skin = new THREE.MeshStandardMaterial({ color: 0xb07a55, roughness: 0.7 });
    const part = (geo: THREE.BufferGeometry, m: THREE.Material, y: number) => {
      const mesh = new THREE.Mesh(geo, m);
      mesh.position.y = y;
      mesh.castShadow = true;
      this.person.add(mesh);
      return mesh;
    };
    part(new THREE.CapsuleGeometry(0.09, 0.62, 8, 20), dark, 0.4); // legs
    part(new THREE.CapsuleGeometry(0.17, 0.42, 8, 24), vest, 1.1); // torso in a hi-vis vest
    part(new THREE.SphereGeometry(0.11, 24, 16), skin, 1.55); // head
    const helmet = part(new THREE.SphereGeometry(0.12, 24, 12, 0, Math.PI * 2, 0, Math.PI / 2), vest, 1.58);
    helmet.scale.y = 0.8;
    const el = document.createElement("div");
    el.className = "cell-tag cell-tag--info";
    el.textContent = "Drag me";
    const tag = new CSS2DObject(el);
    tag.position.y = 1.9;
    this.person.add(tag);
    this.person.position.set(1.9, 0, -1.9);
    this.person.visible = false;
    this.scene.add(this.person);

    this.layZones();

    const canvas = this.renderer.domElement;
    const pointer = (e: PointerEvent) => {
      const r = canvas.getBoundingClientRect();
      return new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
    };
    canvas.addEventListener("pointerdown", (e) => {
      if (!this.person.visible) return;
      this.raycaster.setFromCamera(pointer(e), this.camera);
      if (this.raycaster.intersectObject(this.person, true).length === 0) return;
      this.dragging = true;
      this.controls.enabled = false;
      canvas.setPointerCapture(e.pointerId);
      e.preventDefault();
    });
    canvas.addEventListener("pointermove", (e) => {
      if (!this.person.visible) return;
      this.raycaster.setFromCamera(pointer(e), this.camera);
      if (!this.dragging) {
        canvas.style.cursor = this.raycaster.intersectObject(this.person, true).length ? "grab" : "";
        return;
      }
      const hit = new THREE.Vector3();
      if (!this.raycaster.ray.intersectPlane(this.floor, hit)) return;
      const d = Math.hypot(hit.x, hit.z);
      const r = Math.min(3.4, Math.max(0.45, d));
      this.person.position.set((hit.x / (d || 1)) * r, 0, (hit.z / (d || 1)) * r);
      canvas.style.cursor = "grabbing";
    });
    const drop = (e: PointerEvent) => {
      if (!this.dragging) return;
      this.dragging = false;
      this.controls.enabled = true;
      canvas.style.cursor = "";
      if (canvas.hasPointerCapture(e.pointerId)) canvas.releasePointerCapture(e.pointerId);
    };
    canvas.addEventListener("pointerup", drop);
    canvas.addEventListener("pointercancel", drop);
  }

  /**
   * The scanner's floor fields, sized for this cell and arm with ISO 13855 (safety.ts):
   * protective stop out to S beyond the arm's reach and tool, then reduced speed.
   */
  private layZones(): void {
    for (const z of this.zones) {
      this.scene.remove(z.mesh);
      z.mesh.geometry.dispose();
      z.material.dispose();
    }
    this.zones.length = 0;
    this.separation = separation(currentCell(), currentArm());
    const { stop, slow } = this.separation;
    for (const [inner, outer, colour] of [
      [stop, slow, 0xe8b53a],
      [0.3, stop, 0xd6452b],
    ] as const) {
      const material = new THREE.MeshBasicMaterial({ color: colour, transparent: true, opacity: 0.08, depthWrite: false });
      const mesh = new THREE.Mesh(new THREE.RingGeometry(inner, outer, 128), material);
      mesh.rotation.x = -Math.PI / 2;
      mesh.position.y = 0.006;
      mesh.visible = this.person?.visible ?? false;
      this.scene.add(mesh);
      this.zones.push({ mesh, material });
    }
  }

  setPerson(on: boolean): void {
    this.person.visible = on;
    for (const z of this.zones) z.mesh.visible = on;
    // Start them just outside the slow field, where the arm runs at full speed.
    const r = this.separation.slow + 0.4;
    if (on) this.person.position.set(r * Math.SQRT1_2, 0, -r * Math.SQRT1_2);
  }

  /** Speed-and-separation monitoring: full speed, reduced, or protective stop. */
  private updateSafety(dt: number): void {
    const present = this.person.visible;
    const distance = present ? Math.hypot(this.person.position.x, this.person.position.z) : Infinity;
    const zone = distance < this.separation.stop ? "stop" : distance < this.separation.slow ? "slow" : "clear";
    const target = zone === "stop" ? 0 : zone === "slow" ? 0.35 : 1;
    const factor = this.safety.factor + (target - this.safety.factor) * Math.min(1, dt * 6);
    this.safety = { present, distance, factor: Math.abs(factor - target) < 0.01 ? target : factor, zone };
    const [slow, stop] = this.zones;
    slow.material.opacity = zone === "slow" ? 0.3 : 0.08;
    stop.material.opacity = zone === "stop" ? 0.34 + Math.sin(performance.now() / 150) * 0.08 : 0.08;
  }

  // Vision ------------------------------------------------------------------

  setVision(on: boolean): void {
    this.vision = on;
    this.visionEl.hidden = !on;
  }

  private visionRect(): { x: number; y: number; w: number; h: number } {
    const narrow = this.host.clientWidth < 560;
    const w = narrow ? 168 : 272;
    return { x: 16, y: narrow ? 56 : 64, w, h: Math.round(w / 1.6) };
  }

  private renderVision(): void {
    const { clientHeight: H } = this.host;
    const r = this.visionRect();
    Object.assign(this.visionEl.style, { left: `${r.x}px`, top: `${r.y}px`, width: `${r.w}px`, height: `${r.h}px` });
    this.renderer.setScissorTest(true);
    this.renderer.setScissor(r.x, H - r.y - r.h, r.w, r.h);
    this.renderer.setViewport(r.x, H - r.y - r.h, r.w, r.h);
    this.renderer.render(this.scene, this.visionCamera);
    this.renderer.setScissorTest(false);
    this.renderer.setViewport(0, 0, this.host.clientWidth, H);

    // Detections: project each object's box into the camera frame.
    const boxes: HTMLElement[] = [];
    const corner = new THREE.Vector3();
    for (const o of this.lastState?.objects.values() ?? []) {
      const mesh = this.meshes.get(o.id);
      if (!mesh || o.kind === "billet") continue;
      const k = KINDS[o.kind];
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const sx of [-1, 1]) for (const sy of [-1, 1]) for (const sz of [-1, 1]) {
        corner.set((sx * k.w) / 2, (sy * k.h) / 2, (sz * k.d) / 2);
        mesh.localToWorld(corner).project(this.visionCamera);
        minX = Math.min(minX, corner.x); maxX = Math.max(maxX, corner.x);
        minY = Math.min(minY, corner.y); maxY = Math.max(maxY, corner.y);
      }
      if (maxX < -1 || minX > 1 || maxY < -1 || minY > 1 || corner.z > 1) continue;
      const left = ((Math.max(-1, minX) + 1) / 2) * r.w;
      const right = ((Math.min(1, maxX) + 1) / 2) * r.w;
      const top = ((1 - Math.min(1, maxY)) / 2) * r.h;
      const bottom = ((1 - Math.max(-1, minY)) / 2) * r.h;
      const conf = 0.9 + (hash(o.id) % 90) / 1000;
      const tone = o.damaged ? "bad" : o.fragile ? "warn" : o.kind === "crate" ? "info" : "ok";
      const name = o.kind === "crate" ? "crate 14 kg" : `${o.color} box${o.damaged ? " · damaged" : o.fragile ? " · fragile" : ""}`;
      const b = document.createElement("div");
      b.className = `vision__box vision__box--${tone}`;
      Object.assign(b.style, { left: `${left}px`, top: `${top}px`, width: `${right - left}px`, height: `${bottom - top}px` });
      b.dataset.label = `${name} ${conf.toFixed(2)}`;
      boxes.push(b);
    }
    this.visionBoxes.replaceChildren(...boxes);
  }

  render(dt = 0): void {
    // Boxes travel towards -x, so the belt surface does too.
    // The belt ramps up to speed and brakes so the farthest box stops right on its slot;
    // every riding box moves exactly with the belt surface.
    let remaining = 0;
    for (const r of this.arrivals.values()) remaining = Math.max(remaining, r.fromX - r.toX + r.lead - (this.beltPos - r.s0));
    const target = this.arrivals.size > 0 ? Math.min(this.rideSpeed, Math.sqrt(2 * BELT_ACCEL * remaining) + 0.02) : this.beltSpeed;
    const dv = BELT_ACCEL * dt;
    this.beltVel += Math.max(-dv, Math.min(dv, target - this.beltVel));
    const travel = this.beltVel * dt;
    this.beltPos += travel;
    this.beltTexture.offset.x += travel / BELT_TILE;
    // A box queued this frame may not have a mesh yet; syncObjects makes it and applies the ride.
    for (const id of [...this.arrivals.keys()]) {
      const mesh = this.meshes.get(id);
      if (mesh) this.applyRide(id, mesh);
    }
    this.updateSafety(dt);

    // A move to a standard view eases in, then hands back to the orbit controls.
    if (this.flight) {
      const k = Math.min(1, dt * 6);
      this.camera.position.lerp(this.flight.pos, k);
      this.controls.target.lerp(this.flight.target, k);
      if (this.camera.position.distanceTo(this.flight.pos) < 0.005) this.flight = null;
    }

    // Ease the orbit target towards the gripper, keeping the whole cell in context.
    this.robot.tip.getWorldPosition(this.tipWorld);
    const goal = this.following ? this.tipWorld.clone().multiplyScalar(0.55).add(new THREE.Vector3(0, 0.25, 0)) : null;
    if (goal) {
      this.focus.lerp(goal, Math.min(1, dt * 2.5));
      this.controls.target.copy(this.focus);
    } else {
      this.focus.copy(this.controls.target);
    }

    this.controls.update();
    // The tool frame rides the tip while there is a program to look at.
    this.tcpAxes.visible = this.path !== null;
    if (this.tcpAxes.visible) {
      this.robot.tip.getWorldPosition(this.tcpAxes.position);
      this.robot.tip.getWorldQuaternion(this.tcpAxes.quaternion);
    }
    if (this.effects && this.composer) this.composer.render(dt);
    else this.renderer.render(this.scene, this.camera);
    this.labels.render(this.scene, this.camera);
    this.renderGizmo();
    if (this.vision) this.renderVision();
  }

  /**
   * Photo mode for marketing stills rendered from the twin: no grid, reach ring,
   * labels or orbit, a set camera, and a graphite or warm-grey studio.
   */
  photo(o: { theme: "dark" | "light"; camera: [number, number, number]; target: [number, number, number]; fov?: number }): void {
    // A still shows the cell, not the workspace's overlays.
    this.photographing = true;
    const light = o.theme === "light";
    const bg = new THREE.Color(light ? 0xf2f1ee : 0x15171a);
    this.scene.background = bg;
    this.scene.fog = new THREE.Fog(bg.getHex(), 6, 14);
    (this.floorMesh!.material as THREE.MeshStandardMaterial).color.set(light ? 0xe6e4df : 0x1a1c20);
    this.grid!.visible = false;
    this.reach.visible = false;
    this.labels.domElement.style.display = "none";
    this.key!.intensity = light ? 2.1 : 2.6;
    this.rim!.intensity = light ? 0.35 : 0.9;
    this.renderer.toneMappingExposure = light ? 1.0 : 1.1;
    this.controls.autoRotate = false;
    this.following = false;
    this.camera.fov = o.fov ?? 34;
    this.camera.position.set(...o.camera);
    this.controls.target.set(...o.target);
    this.controls.update();
    this.camera.updateProjectionMatrix();
  }

  /** Photo mode: stand the person at a floor position (x, z) and show the reach envelope. */
  stage(o: { person?: [number, number]; ring?: boolean }): void {
    if (o.person) {
      this.setPerson(true);
      this.person.position.set(o.person[0], 0, o.person[1]);
    }
    if (o.ring) this.reach.visible = true;
  }

  private resize(): void {
    const { clientWidth: w, clientHeight: h } = this.host;
    if (!w || !h) return;
    this.renderer.setSize(w, h);
    if (this.composer) {
      this.composer.setPixelRatio(this.renderer.getPixelRatio());
      this.composer.setSize(w, h);
    }
    this.labels.setSize(w, h);
    this.camera.aspect = w / h;
    // Pull back on narrow screens so the whole cell stays in view.
    this.camera.zoom = Math.min(1, (w / h) / 1.3);
    this.camera.updateProjectionMatrix();
  }
}

/** One tile of belt texture along the conveyor, m. */
const BELT_TILE = 0.25;
/** Belt acceleration and braking, m/s². */
const BELT_ACCEL = 0.9;

/** Dark rubber belt with cleats, tiled along the conveyor so it can scroll. */
function beltTexture(): THREE.CanvasTexture {
  const c = document.createElement("canvas");
  c.width = 256;
  c.height = 64;
  const g = c.getContext("2d")!;
  g.fillStyle = "#0b0d11";
  g.fillRect(0, 0, 256, 64);
  g.fillStyle = "#1a1f27";
  for (let x = 0; x < 256; x += 32) g.fillRect(x, 0, 6, 64);
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.repeat.set((CONVEYOR.x1 - CONVEYOR.x0) / BELT_TILE, 1);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

function hash(s: string): number {
  let h = 0;
  for (const ch of s) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return h;
}

/** Centre a model on the origin and scale each axis to a target size (after an optional turn). */
function fit(model: THREE.Object3D, size: { w: number; h: number; d: number }, turn: number): THREE.Object3D {
  model.rotation.y = turn;
  model.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(model);
  const dims = box.getSize(new THREE.Vector3());
  const centre = box.getCenter(new THREE.Vector3());
  const inner = new THREE.Group();
  inner.add(model);
  model.position.sub(centre);
  const outer = new THREE.Group();
  outer.add(inner);
  inner.scale.set(size.w / dims.x, size.h / dims.y, size.d / dims.z);
  return outer;
}

/**
 * The shop floor grid: 100 mm lines that fade out close in, 500 mm lines, and stronger 1 m
 * lines, anti-aliased in the shader and fading with distance instead of ending at an edge.
 */
function engineeringGrid(): THREE.Mesh {
  const material = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    toneMapped: false,
    uniforms: { uColor: { value: new THREE.Color(0xffffff) }, uFade: { value: 9 } },
    vertexShader: /* glsl */ `
      varying vec3 vWorld;
      void main() {
        vec4 w = modelMatrix * vec4(position, 1.0);
        vWorld = w.xyz;
        gl_Position = projectionMatrix * viewMatrix * w;
      }`,
    fragmentShader: /* glsl */ `
      uniform vec3 uColor;
      uniform float uFade;
      varying vec3 vWorld;
      float lines(vec2 p, float size, float width) {
        vec2 c = p / size;
        vec2 g = abs(fract(c - 0.5) - 0.5) / fwidth(c);
        return 1.0 - min(min(g.x, g.y) / width, 1.0);
      }
      void main() {
        vec2 p = vWorld.xz;
        float dist = length(p);
        float minor = lines(p, 0.1, 1.0) * 0.045 * (1.0 - smoothstep(1.5, 3.5, dist));
        float half_ = lines(p, 0.5, 1.0) * 0.08;
        float major = lines(p, 1.0, 1.25) * 0.17;
        float a = max(max(minor, half_), major) * (1.0 - smoothstep(uFade * 0.4, uFade, dist));
        if (a < 0.002) discard;
        gl_FragColor = vec4(uColor, a);
      }`,
  });
  const grid = new THREE.Mesh(new THREE.PlaneGeometry(24, 24), material);
  grid.rotation.x = -Math.PI / 2;
  grid.renderOrder = 1;
  return grid;
}

let hazard: THREE.CanvasTexture | null = null;

/** Yellow and black floor tape, one 100 mm repeat; strips clone it and set their own repeat. */
function hazardTexture(): THREE.CanvasTexture {
  if (hazard) return hazard;
  const canvas = document.createElement("canvas");
  canvas.width = 64;
  canvas.height = 32;
  const g = canvas.getContext("2d")!;
  g.fillStyle = "#16181b";
  g.fillRect(0, 0, 64, 32);
  g.fillStyle = "#e2b13c";
  for (const x0 of [-32, 0, 32, 64]) {
    g.beginPath();
    g.moveTo(x0, 32);
    g.lineTo(x0 + 16, 32);
    g.lineTo(x0 + 48, 0);
    g.lineTo(x0 + 32, 0);
    g.closePath();
    g.fill();
  }
  hazard = new THREE.CanvasTexture(canvas);
  hazard.colorSpace = THREE.SRGBColorSpace;
  hazard.wrapS = THREE.RepeatWrapping;
  hazard.anisotropy = 4;
  return hazard;
}

/** A crisp axis letter for the corner axes. */
function letterTexture(text: string, colour: number): THREE.CanvasTexture {
  const canvas = document.createElement("canvas");
  canvas.width = 64;
  canvas.height = 64;
  const g = canvas.getContext("2d")!;
  g.fillStyle = `#${new THREE.Color(colour).lerp(new THREE.Color(0xffffff), 0.3).getHexString()}`;
  g.font = "600 44px 'IBM Plex Mono', ui-monospace, monospace";
  g.textAlign = "center";
  g.textBaseline = "middle";
  g.fillText(text, 32, 34);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

/** Plain 1 m and 500 mm floor lines for when effects are off: no custom shader. */
function simpleGrid(): THREE.LineSegments {
  const points: number[] = [];
  const half = 5;
  for (let i = -half * 2; i <= half * 2; i++) {
    const v = i / 2;
    points.push(v, 0, -half, v, 0, half, -half, 0, v, half, 0, v);
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(points, 3));
  return new THREE.LineSegments(geometry, new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.08, depthWrite: false }));
}
