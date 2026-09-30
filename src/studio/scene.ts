import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { CSS2DObject, CSS2DRenderer } from "three/addons/renderers/CSS2DRenderer.js";
import type { Color } from "../shared/plan.ts";
import { BIN, BOX, CellState, FLOOR_Y, LOCATIONS, PALLET_SIZE, PEDESTAL_HEIGHT } from "./cell.ts";
import { REACH, type Joints } from "./kinematics.ts";
import { RobotModel } from "./robot.ts";

const BOX_COLORS: Record<Color, number> = {
  red: 0xd6452b,
  blue: 0x2f6fdb,
  yellow: 0xe8b53a,
  green: 0x2eaf6b,
};

export class CellScene {
  readonly robot = new RobotModel();
  private readonly renderer: THREE.WebGLRenderer;
  private readonly labels = new CSS2DRenderer();
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.PerspectiveCamera(38, 1, 0.05, 50);
  private readonly controls: OrbitControls;
  // Everything cell-related lives in the robot base frame, on top of the pedestal.
  private readonly world = new THREE.Group();
  private readonly boxes = new Map<string, THREE.Mesh>();
  private path: THREE.Line | null = null;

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

    this.camera.position.set(2.6, 2.35, 3.1);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.target.set(0, 0.45, 0.05);
    this.controls.enableDamping = true;
    this.controls.minDistance = 1.8;
    this.controls.maxDistance = 7;
    this.controls.maxPolarAngle = Math.PI * 0.47;
    this.controls.update();

    this.addLights();
    this.addFloor();
    this.addFixtures();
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

  private addFixtures(): void {
    const graphite = new THREE.MeshStandardMaterial({ color: 0x1c222b, roughness: 0.6, metalness: 0.3 });
    const rail = new THREE.MeshStandardMaterial({ color: 0x3a4350, roughness: 0.4, metalness: 0.6 });
    const belt = new THREE.MeshStandardMaterial({ color: 0x0b0d11, roughness: 0.9 });
    const wood = new THREE.MeshStandardMaterial({ color: 0x9a7650, roughness: 0.85 });
    const woodDark = new THREE.MeshStandardMaterial({ color: 0x6e5334, roughness: 0.9 });
    const binMat = new THREE.MeshStandardMaterial({ color: 0x4a5462, roughness: 0.5, metalness: 0.4 });

    const add = (mesh: THREE.Mesh, x: number, y: number, z: number) => {
      mesh.position.set(x, y, z);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      this.world.add(mesh);
      return mesh;
    };
    const slab = (w: number, h: number, d: number, m: THREE.Material) => new THREE.Mesh(new THREE.BoxGeometry(w, h, d), m);

    // Pedestal
    add(new THREE.Mesh(new THREE.CylinderGeometry(0.16, 0.2, PEDESTAL_HEIGHT, 48), graphite), 0, -PEDESTAL_HEIGHT / 2, 0);

    // Conveyor: body, belt and side rails
    const conveyorTop = 0.15;
    const bodyH = conveyorTop - FLOOR_Y - 0.03;
    add(slab(1.9, bodyH, 0.42, graphite), 0, FLOOR_Y + bodyH / 2, -0.72);
    add(slab(1.9, 0.03, 0.4, belt), 0, conveyorTop - 0.015, -0.72);
    for (const side of [-1, 1]) add(slab(1.94, 0.05, 0.03, rail), 0, conveyorTop + 0.005, -0.72 + side * 0.225);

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

    for (const loc of LOCATIONS) {
      const el = document.createElement("div");
      el.className = "cell-label";
      el.textContent = loc.label;
      const label = new CSS2DObject(el);
      const xs = loc.slotXZ.map(([x]) => x);
      const zs = loc.slotXZ.map(([, z]) => z);
      const cx = (Math.min(...xs) + Math.max(...xs)) / 2;
      const cz = (Math.min(...zs) + Math.max(...zs)) / 2;
      label.position.set(cx, loc.kind === "conveyor" ? 0.62 : 0.05, loc.kind === "conveyor" ? cz - 0.3 : cz + 0.34);
      this.world.add(label);
    }
  }

  /** Makes the box meshes match a cell state. */
  syncBoxes(state: CellState): void {
    for (const b of state.boxes.values()) {
      let mesh = this.boxes.get(b.id);
      if (!mesh) {
        mesh = new THREE.Mesh(
          new THREE.BoxGeometry(BOX.w, BOX.h, BOX.d),
          new THREE.MeshStandardMaterial({ color: BOX_COLORS[b.color], roughness: 0.72 }),
        );
        const tape = new THREE.Mesh(
          new THREE.BoxGeometry(BOX.w + 0.002, 0.004, 0.05),
          new THREE.MeshStandardMaterial({ color: 0xf3f1ec, roughness: 0.6, transparent: true, opacity: 0.55 }),
        );
        tape.position.y = BOX.h / 2;
        mesh.add(tape);
        mesh.castShadow = true;
        mesh.receiveShadow = true;
        this.boxes.set(b.id, mesh);
        this.world.add(mesh);
      }
      mesh.position.set(...state.centre(b.id));
      mesh.rotation.set(0, 0, 0);
    }
  }

  placeBox(id: string, position: [number, number, number], yaw = 0): void {
    const mesh = this.boxes.get(id);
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
    this.camera.zoom = Math.min(1, (w / h) / 1.25);
    this.camera.updateProjectionMatrix();
  }
}
