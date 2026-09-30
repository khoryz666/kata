import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { CSS2DObject, CSS2DRenderer } from "three/addons/renderers/CSS2DRenderer.js";
import type { Color } from "../shared/plan.ts";
import {
  BIN,
  CNC,
  CellState,
  FLOOR_Y,
  KINDS,
  LOCATIONS,
  PALLET_SIZE,
  PARTS_TABLE,
  PEDESTAL_HEIGHT,
  type ObjectState,
} from "./cell.ts";
import { REACH, type Joints } from "./kinematics.ts";
import { RobotModel } from "./robot.ts";

const BOX_COLORS: Record<Color, number> = {
  red: 0xd6452b,
  blue: 0x2f6fdb,
  yellow: 0xe8b53a,
  green: 0x2eaf6b,
};

const RAW = new THREE.MeshStandardMaterial({ color: 0x8e959e, roughness: 0.62, metalness: 0.55 });
const MACHINED = new THREE.MeshStandardMaterial({ color: 0xdfe3e8, roughness: 0.18, metalness: 0.95 });
const ANODISED = new THREE.MeshStandardMaterial({ color: 0xff5a1f, roughness: 0.3, metalness: 0.6 });

function tag(text: string, tone: "warn" | "bad" | "info"): CSS2DObject {
  const el = document.createElement("div");
  el.className = `cell-tag cell-tag--${tone}`;
  el.textContent = text;
  return new CSS2DObject(el);
}

export class CellScene {
  readonly robot = new RobotModel();
  private readonly renderer: THREE.WebGLRenderer;
  private readonly labels = new CSS2DRenderer();
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.PerspectiveCamera(38, 1, 0.05, 50);
  private readonly controls: OrbitControls;
  // Everything cell-related lives in the robot base frame, on top of the pedestal.
  private readonly world = new THREE.Group();
  private readonly meshes = new Map<string, THREE.Object3D>();
  private readonly finishedParts = new Map<string, THREE.Object3D>();
  private path: THREE.Line | null = null;
  private hatch: THREE.Mesh | null = null;
  private spindle: THREE.Mesh | null = null;
  private beacon: THREE.MeshStandardMaterial | null = null;
  private cutLight: THREE.PointLight | null = null;

  constructor(private readonly host: HTMLElement) {
    this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: "high-performance" });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    host.append(this.renderer.domElement);

    this.labels.domElement.className = "cell-labels";
    host.append(this.labels.domElement);

    this.scene.background = new THREE.Color(0x12161c);
    this.scene.fog = new THREE.Fog(0x12161c, 7, 16);
    this.world.position.y = PEDESTAL_HEIGHT;
    this.scene.add(this.world);

    this.camera.position.set(2.6, 2.45, 3.2);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.target.set(0, 0.4, 0);
    this.controls.enableDamping = true;
    this.controls.minDistance = 1.8;
    this.controls.maxDistance = 7;
    this.controls.maxPolarAngle = Math.PI * 0.47;
    this.controls.update();

    this.addLights();
    this.addFloor();
    this.addFixtures();
    this.addMachine();
    this.world.add(this.robot.root);

    new ResizeObserver(() => this.resize()).observe(host);
    this.resize();
  }

  private addLights(): void {
    this.scene.add(new THREE.HemisphereLight(0xdfe6ee, 0x0e1116, 1.1));
    const key = new THREE.DirectionalLight(0xffffff, 2.4);
    key.position.set(3, 6, 2.5);
    key.castShadow = true;
    key.shadow.mapSize.set(2048, 2048);
    Object.assign(key.shadow.camera, { left: -3, right: 3, top: 3, bottom: -3, near: 1, far: 15 });
    key.shadow.bias = -0.0004;
    this.scene.add(key);
    const rim = new THREE.DirectionalLight(0xff5a1f, 0.6);
    rim.position.set(-4, 2, -3);
    this.scene.add(rim);
  }

  private addFloor(): void {
    const floor = new THREE.Mesh(
      new THREE.PlaneGeometry(40, 40),
      new THREE.MeshStandardMaterial({ color: 0x151a21, roughness: 0.95 }),
    );
    floor.rotation.x = -Math.PI / 2;
    floor.receiveShadow = true;
    this.scene.add(floor);

    const grid = new THREE.GridHelper(10, 40, 0x2a313c, 0x1f262f);
    grid.position.y = 0.002;
    this.scene.add(grid);

    // Reach envelope on the floor, in the digital-twin colour.
    const ring = new THREE.Line(
      new THREE.BufferGeometry().setFromPoints(
        Array.from({ length: 129 }, (_, i) => {
          const a = (i / 128) * Math.PI * 2;
          return new THREE.Vector3(Math.cos(a) * REACH, 0.004, Math.sin(a) * REACH);
        }),
      ),
      new THREE.LineDashedMaterial({ color: 0x2ec4b6, dashSize: 0.06, gapSize: 0.05, transparent: true, opacity: 0.5 }),
    );
    ring.computeLineDistances();
    this.scene.add(ring);
  }

  private add(mesh: THREE.Mesh, x: number, y: number, z: number): THREE.Mesh {
    mesh.position.set(x, y, z);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    this.world.add(mesh);
    return mesh;
  }

  private addFixtures(): void {
    const graphite = new THREE.MeshStandardMaterial({ color: 0x1c222b, roughness: 0.6, metalness: 0.3 });
    const rail = new THREE.MeshStandardMaterial({ color: 0x3a4350, roughness: 0.4, metalness: 0.6 });
    const belt = new THREE.MeshStandardMaterial({ color: 0x0b0d11, roughness: 0.9 });
    const wood = new THREE.MeshStandardMaterial({ color: 0x9a7650, roughness: 0.85 });
    const woodDark = new THREE.MeshStandardMaterial({ color: 0x6e5334, roughness: 0.9 });
    const binMat = new THREE.MeshStandardMaterial({ color: 0x4a5462, roughness: 0.5, metalness: 0.4 });
    const add = this.add.bind(this);
    const slab = (w: number, h: number, d: number, m: THREE.Material) => new THREE.Mesh(new THREE.BoxGeometry(w, h, d), m);

    // Pedestal
    add(new THREE.Mesh(new THREE.CylinderGeometry(0.16, 0.2, PEDESTAL_HEIGHT, 48), graphite), 0, -PEDESTAL_HEIGHT / 2, 0);

    // Conveyor: body, belt and side rails, with the vision camera on a gantry
    const conveyorTop = 0.15;
    const bodyH = conveyorTop - FLOOR_Y - 0.03;
    add(slab(1.9, bodyH, 0.42, graphite), 0, FLOOR_Y + bodyH / 2, -0.72);
    add(slab(1.9, 0.03, 0.4, belt), 0, conveyorTop - 0.015, -0.72);
    for (const side of [-1, 1]) add(slab(1.94, 0.05, 0.03, rail), 0, conveyorTop + 0.005, -0.72 + side * 0.225);
    for (const side of [-1, 1]) add(slab(0.03, 0.62, 0.03, rail), 1.02 * side, conveyorTop + 0.31, -0.93);
    add(slab(2.07, 0.04, 0.04, rail), 0, conveyorTop + 0.62, -0.93);
    const camera = add(slab(0.12, 0.07, 0.09, graphite), 0.9, conveyorTop + 0.57, -0.93);
    const lens = new THREE.Mesh(
      new THREE.CylinderGeometry(0.022, 0.022, 0.02, 24),
      new THREE.MeshStandardMaterial({ color: 0x2ec4b6, emissive: 0x2ec4b6, emissiveIntensity: 0.6 }),
    );
    lens.position.set(0, -0.04, 0.02);
    camera.add(lens);

    // Pallets
    for (const x of [0.72, -0.72]) {
      const [w, d] = PALLET_SIZE;
      add(slab(w, 0.025, d, wood), x, -0.4625, 0.36);
      for (const dz of [-d / 2 + 0.04, 0, d / 2 - 0.04]) add(slab(w, 0.1, 0.07, woodDark), x, -0.525, 0.36 + dz);
      add(slab(w, 0.025, d, wood), x, FLOOR_Y + 0.0125, 0.36);
    }

    // Reject bin
    const [bx, bz] = BIN.center;
    const [bw, bd] = BIN.size;
    const wallH = BIN.wallTop - FLOOR_Y;
    add(slab(bw, 0.07, bd, binMat), bx, FLOOR_Y + 0.035, bz);
    for (const side of [-1, 1]) {
      add(slab(bw, wallH, 0.03, binMat), bx, FLOOR_Y + wallH / 2, bz + side * (bd / 2 - 0.015));
      add(slab(0.03, wallH, bd, binMat), bx + side * (bw / 2 - 0.015), FLOOR_Y + wallH / 2, bz);
    }

    // Parts table with a nest for each billet
    const [tx, tz] = PARTS_TABLE.center;
    const [tw, td] = PARTS_TABLE.size;
    const tableTop = -0.15;
    add(slab(tw, 0.04, td, rail), tx, tableTop - 0.02, tz);
    for (const [lx, lz] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) {
      add(slab(0.035, tableTop - 0.04 - FLOOR_Y, 0.035, graphite), tx + lx * (tw / 2 - 0.03), (tableTop - 0.04 + FLOOR_Y) / 2, tz + lz * (td / 2 - 0.03));
    }
    const nest = new THREE.MeshStandardMaterial({ color: 0x0e1116, roughness: 0.8 });
    for (const [x, z] of LOCATIONS.find((l) => l.id === "parts_table")!.slotXZ) {
      const ring = new THREE.Mesh(new THREE.CylinderGeometry(0.055, 0.055, 0.006, 32), nest);
      ring.position.set(x, tableTop + 0.003, z);
      ring.receiveShadow = true;
      this.world.add(ring);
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
        conveyor: [cx, 0.62, cz - 0.3],
        parts_table: [cx + 0.12, 0.02, cz],
        cnc: [cx - 0.12, 0.38, cz],
      };
      label.position.set(...(at[loc.id] ?? [cx, 0.05, cz + 0.34]));
      this.world.add(label);
    }
  }

  private addMachine(): void {
    const body = new THREE.MeshStandardMaterial({ color: 0x2a313c, roughness: 0.5, metalness: 0.4 });
    const trim = new THREE.MeshStandardMaterial({ color: 0x3a4350, roughness: 0.35, metalness: 0.6 });
    const glass = new THREE.MeshStandardMaterial({
      color: 0x9fb4c8,
      roughness: 0.1,
      metalness: 0.2,
      transparent: true,
      opacity: 0.22,
      depthWrite: false,
    });
    const [cx, cz] = CNC.center;
    const [w, d] = CNC.size;
    const bed = -0.1;
    const add = this.add.bind(this);
    const slab = (sw: number, sh: number, sd: number, m: THREE.Material) => new THREE.Mesh(new THREE.BoxGeometry(sw, sh, sd), m);

    // Cabinet and table
    add(slab(w, bed - FLOOR_Y, d, body), cx, (bed + FLOOR_Y) / 2, cz);
    add(slab(w - 0.06, 0.02, d - 0.06, trim), cx, bed - 0.01, cz);
    // Vise: two jaws around the part
    for (const side of [-1, 1]) add(slab(0.16, 0.05, 0.03, trim), cx, bed + 0.025, cz + side * 0.07);

    // Glass guarding with a steel frame
    const wallH = CNC.wallTop - bed;
    const wy = bed + wallH / 2;
    for (const side of [-1, 1]) {
      const a = add(slab(w, wallH, 0.012, glass), cx, wy, cz + side * (d / 2 - 0.006));
      const b = add(slab(0.012, wallH, d, glass), cx + side * (w / 2 - 0.006), wy, cz);
      a.castShadow = b.castShadow = false;
    }
    for (const [sx, sz] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) {
      add(slab(0.025, wallH, 0.025, trim), cx + sx * (w / 2 - 0.012), wy, cz + sz * (d / 2 - 0.012));
    }

    // Column and spindle head at the back of the machine
    add(slab(0.14, 0.95, d * 0.7, body), cx - w / 2 - 0.07, bed + 0.475 - 0.1, cz);
    // Parked high and to the back so the gripper can drop straight into the vise.
    const arm = add(slab(0.24, 0.08, 0.1, body), cx - w / 2 + 0.07, 0.7, cz);
    const spindle = new THREE.Mesh(new THREE.CylinderGeometry(0.03, 0.02, 0.18, 24), trim);
    spindle.position.set(0.08, -0.13, 0);
    arm.add(spindle);
    this.spindle = spindle;

    // Sliding roof hatch: open while the arm loads, shut while cutting
    this.hatch = add(slab(w, 0.012, d, glass), cx, CNC.wallTop + 0.006, cz);
    this.hatch.castShadow = false;

    // Status beacon and the glow of the cut
    this.beacon = new THREE.MeshStandardMaterial({ color: 0x2ec4b6, emissive: 0x2ec4b6, emissiveIntensity: 0.8 });
    add(new THREE.Mesh(new THREE.CylinderGeometry(0.025, 0.025, 0.08, 20), this.beacon), cx + w / 2 - 0.04, CNC.wallTop + 0.05, cz - d / 2 + 0.04);
    this.cutLight = new THREE.PointLight(0xffb27a, 0, 0.9, 2);
    this.cutLight.position.set(cx, bed + 0.12, cz);
    this.world.add(this.cutLight);
    this.setMachine(1, 0, 0);
  }

  /** hatch: 1 open, 0 shut. spindle: 1 while cutting. */
  setMachine(hatch: number, spindle: number, time: number): void {
    const [cx] = CNC.center;
    const [w] = CNC.size;
    if (this.hatch) this.hatch.position.x = cx - hatch * (w - 0.04);
    if (this.spindle) {
      this.spindle.position.y = -0.13 - spindle * 0.1;
      this.spindle.rotation.y = time * 40 * spindle;
    }
    if (this.beacon) {
      const colour = spindle ? 0xff5a1f : 0x2ec4b6;
      this.beacon.color.setHex(colour);
      this.beacon.emissive.setHex(colour);
    }
    if (this.cutLight) this.cutLight.intensity = spindle ? 1.4 + Math.sin(time * 37) * 0.5 : 0;
  }

  private makeObject(o: ObjectState): THREE.Object3D {
    const k = KINDS[o.kind];
    let mesh: THREE.Mesh;
    if (o.kind === "billet") {
      mesh = new THREE.Mesh(new THREE.CylinderGeometry(k.w / 2, k.w / 2, k.h, 32), RAW);
      const band = new THREE.Mesh(new THREE.CylinderGeometry(k.w / 2 + 0.002, k.w / 2 + 0.002, 0.018, 32), ANODISED);
      band.position.y = k.h * 0.18;
      band.visible = false;
      mesh.add(band);
      this.finishedParts.set(o.id, band);
    } else if (o.kind === "crate") {
      mesh = new THREE.Mesh(
        new THREE.BoxGeometry(k.w, k.h, k.d),
        new THREE.MeshStandardMaterial({ color: 0x5b6472, roughness: 0.55, metalness: 0.5 }),
      );
      const slats = new THREE.MeshStandardMaterial({ color: 0x3a4350, roughness: 0.4, metalness: 0.7 });
      for (const y of [-0.05, 0.05]) {
        const s = new THREE.Mesh(new THREE.BoxGeometry(k.w + 0.006, 0.02, k.d + 0.006), slats);
        s.position.y = y;
        mesh.add(s);
      }
      const t = tag("14 kg", "info");
      t.position.y = k.h / 2 + 0.06;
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
        t.position.y = k.h / 2 + 0.06;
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
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    return mesh;
  }

  /** Makes the object meshes match a cell state. */
  syncObjects(state: CellState): void {
    for (const o of state.objects.values()) {
      let mesh = this.meshes.get(o.id);
      if (!mesh) {
        mesh = this.makeObject(o);
        this.meshes.set(o.id, mesh);
        this.world.add(mesh);
      }
      mesh.position.set(...state.centre(o.id));
      mesh.rotation.set(0, 0, 0);
      if (o.kind === "billet") {
        const band = this.finishedParts.get(o.id)!;
        band.visible = Boolean(o.finished);
        (mesh as THREE.Mesh).material = o.finished ? MACHINED : RAW;
      }
    }
  }

  placeObject(id: string, position: [number, number, number], yaw = 0): void {
    const mesh = this.meshes.get(id);
    if (!mesh) return;
    mesh.position.set(...position);
    mesh.rotation.set(0, yaw, 0);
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
      new THREE.LineDashedMaterial({ color: 0x2ec4b6, dashSize: 0.04, gapSize: 0.03, transparent: true, opacity: 0.85 }),
    );
    this.path.computeLineDistances();
    this.world.add(this.path);
  }

  render(): void {
    this.controls.update();
    this.renderer.render(this.scene, this.camera);
    this.labels.render(this.scene, this.camera);
  }

  private resize(): void {
    const { clientWidth: w, clientHeight: h } = this.host;
    if (!w || !h) return;
    this.renderer.setSize(w, h);
    this.labels.setSize(w, h);
    this.camera.aspect = w / h;
    // Pull back on narrow screens so the whole cell stays in view.
    this.camera.zoom = Math.min(1, (w / h) / 1.3);
    this.camera.updateProjectionMatrix();
  }
}
