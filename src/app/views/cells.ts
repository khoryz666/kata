// Cells: describe the stations around a robot, in words or field by field. The 3D preview
// updates as you type, slots out of the arm's reach are flagged, and an online robot can be
// used to measure a station: jog the gripper to its centre and press "Use robot position".

import type { Color, ObjectKind } from "../../shared/plan.ts";
import { ARM_MODELS, ARMS, type ArmModel } from "../../studio/arms.ts";
import { applyCellEdits, describeCell } from "../../studio/celledit.ts";
import { plan as askPlanner, plannerMode, type PlannerMode } from "../../studio/planner.ts";
import { selectorText } from "../../studio/plantext.ts";
import { BUILTIN_KINDS, DEFAULT_CELL, FLOOR_Y, KINDS, SAFEGUARDING, SAFEGUARDING_KINDS, safeguardingOf, stationSlots, validateCell, type CellDefinition, type Safeguarding, type ObjectState, type StationDef, type StationKind } from "../../studio/cell.ts";
import { forward, solveIK, type Joints } from "../../studio/kinematics.ts";
import { SCANNER_DEFAULTS, SCANNER_LIMITS, scannerSettings, separation, type ScannerSettings } from "../../studio/safety.ts";
import { busy, emptyState, field, h, toast, when } from "../dom.ts";
import { fresh, live, watch } from "../live.ts";
import { app, canOperate, isOwner, loadCells, loadRobots, online, type CellRow } from "../state.ts";
import { api, db } from "../supabase.ts";
import { animate, showCell, stage, viewBar } from "../stage.ts";

const KIND_LABELS: Record<StationKind, string> = { conveyor: "Conveyor", pallet: "Pallet", bin: "Bin", table: "Table", machine: "Machine (CNC)" };
const DEFAULTS: Record<StationKind, Omit<StationDef, "id" | "label" | "center">> = {
  conveyor: { kind: "conveyor", size: [1.6, 0.46], surface: 0.15, grid: [5, 1], maxLayers: 1, accepts: ["box", "crate"] },
  pallet: { kind: "pallet", size: [0.62, 0.5], surface: -0.45, grid: [2, 2], maxLayers: 4, accepts: ["box", "crate"] },
  bin: { kind: "bin", size: [0.66, 0.34], surface: -0.53, grid: [2, 1], maxLayers: 2, accepts: ["box", "billet"] },
  table: { kind: "table", size: [0.6, 0.5], surface: -0.15, grid: [2, 2], maxLayers: 1, accepts: ["box"] },
  machine: { kind: "machine", size: [0.56, 0.52], surface: -0.1, grid: [1, 1], maxLayers: 1, accepts: ["billet"] },
};
const COLOURS: Color[] = ["red", "blue", "yellow", "green"];
const mm = (m: number) => Math.round(m * 1000);
let mode: PlannerMode | null = null;

/** What a described change did, shown above the form once it has been rebuilt for the new cell. */
interface Report {
  said?: string;
  applied: string[];
  refused: string[];
}

/** Moves a station; fixed slots move with it. */
function setCenter(st: StationDef, center: [number, number]): void {
  const [dx, dz] = [center[0] - st.center[0], center[1] - st.center[1]];
  if (st.slots) st.slots = st.slots.map(([x, z]) => [Number((x + dx).toFixed(4)), Number((z + dz).toFixed(4))]);
  st.center = center;
}

const BLANK: CellDefinition = {
  v: 1,
  name: "New cell",
  description: "",
  stations: [
    { id: "infeed", label: "Infeed table", center: [0.6, 0.45], ...DEFAULTS.table },
    { id: "pallet_1", label: "Pallet 1", center: [-0.7, 0.35], ...DEFAULTS.pallet },
  ],
  objects: [],
};

export async function cellsView(root: HTMLElement, editId?: string): Promise<void> {
  animate(null);
  await loadCells();
  if (editId !== undefined) return editor(root, editId === "new" ? null : editId);

  // The latest safety validation for each cell, as its editor shows it.
  const { data: checks } = app.cells.length
    ? await db.from("cell_validations").select("cell_id, status, submitted_at").in("cell_id", app.cells.map((c) => c.id)).order("submitted_at", { ascending: false })
    : { data: [] };
  const validation = (id: string) => (checks ?? []).find((v) => v.cell_id === id)?.status as "submitted" | "approved" | "rejected" | undefined;
  const VALIDATION = {
    approved: ["status--finished", "Validated"],
    submitted: ["status--note", "Submitted"],
    rejected: ["status--faulted", "Rejected"],
  } as const;

  const startDemo = canOperate() ? h("a", { class: "btn", href: "#/cells/new?from=demo" }, "Start from the demo cell") : null;
  const newCell = canOperate() ? h("a", { class: "btn btn-ink", href: "#/cells/new" }, "New cell") : null;
  const table = h(
    "table",
    { class: "table table--select" },
    h("thead", {}, h("tr", {}, ...["Cell", "Arm", "Stations", "Safety validation", "Edited"].map((t) => h("th", { scope: "col" }, t)))),
    h(
      "tbody",
      {},
      ...app.cells.map((c) => {
        const v = validation(c.id);
        const [tone, text] = v ? VALIDATION[v] : ["", "Not validated"];
        const tr = h(
          "tr",
          { tabindex: 0 },
          h("td", {}, h("a", { class: "cell-link", href: `#/cells/${c.id}` }, c.name), h("span", { class: "muted cell-desc" }, c.definition.description || "No description")),
          h("td", {}, c.definition.arm ?? "UR10e"),
          h("td", { class: "mono" }, String(c.definition.stations.length)),
          h("td", {}, h("span", { class: `status ${tone}` }, text)),
          h("td", { class: "mono" }, when(c.updated_at)),
        );
        // The whole row opens the cell; the name is the link for keyboards and screen readers.
        tr.addEventListener("click", (e) => {
          if (!(e.target as HTMLElement).closest("a")) location.hash = `#/cells/${c.id}`;
        });
        tr.addEventListener("keydown", (e) => {
          if (e.key === "Enter") location.hash = `#/cells/${c.id}`;
        });
        return tr;
      }),
    ),
  );
  root.replaceChildren(
    h(
      "section",
      { class: "app-page app-page--wide" },
      h(
        "header",
        { class: "app-page__head app-page__head--split" },
        h("div", {}, h("h1", {}, "Cells"), h("p", {}, "A cell is the layout around one robot: where the conveyors, pallets, bins, tables and machines are, and what starts on them.")),
        app.cells.length ? h("div", { class: "row" }, startDemo, newCell) : null,
      ),
      app.cells.length
        ? h("div", { class: "table-wrap" }, table)
        : emptyState(
            "No cells yet",
            canOperate()
              ? "Programs use the Studio's demo cell until you lay out your own. Starting from the demo cell is the quickest way to see how one is built."
              : "Programs use the Studio's demo cell until an operator lays out your own.",
            startDemo,
            newCell,
          ),
    ),
  );
}

interface Validation {
  id: string;
  status: "submitted" | "approved" | "rejected";
  safeguarding: Safeguarding;
  risk_assessment_ref: string;
  integrator: string;
  validated_on: string;
  safety_checksum: string;
  submitted_at: string;
  reviewed_at: string | null;
  review_note: string | null;
}

const day = (iso: string) => new Date(iso.length === 10 ? `${iso}T00:00:00` : iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });

/** The cell's on-site safety validation: its status, and (for owners) a form to record a new one. */
function validationSection(cell: CellRow, owner: boolean): HTMLElement {
  const body = h("div", { class: "validation__body" }, h("p", { class: "muted" }, "Loading…"));

  async function load() {
    const { data, error } = await db
      .from("cell_validations")
      .select("id, status, safeguarding, risk_assessment_ref, integrator, validated_on, safety_checksum, submitted_at, reviewed_at, review_note")
      .eq("cell_id", cell.id)
      .order("submitted_at", { ascending: false });
    if (error) {
      body.replaceChildren(h("p", { class: "muted" }, `Couldn't load the validation: ${error.message}`));
      return;
    }
    const rows = (data ?? []) as Validation[];
    const latest = rows[0];
    const approved = rows.find((v) => v.status === "approved");
    // The cell's last save is the only edit time the client has, so a sign-off older than it counts as out of date.
    const current = Boolean(approved?.reviewed_at && new Date(approved.reviewed_at) >= new Date(cell.updated_at));

    const parts: HTMLElement[] = [];
    if (!latest) {
      parts.push(h("p", { class: "validation__status" }, "Not validated yet. Runs on a real robot need Seventh Axis's approval of an on-site validation."));
    } else {
      const status =
        latest.status === "approved"
          ? `Approved by Seventh Axis on ${day(latest.reviewed_at ?? latest.submitted_at)}`
          : latest.status === "rejected"
            ? `Rejected: ${latest.review_note ?? "no reason given"}`
            : "Submitted, waiting for Seventh Axis";
      parts.push(
        h("p", { class: `validation__status validation__status--${latest.status}` }, status),
        h(
          "dl",
          { class: "validation__facts" },
          h("dt", {}, "Risk assessment"),
          h("dd", {}, latest.risk_assessment_ref),
          h("dt", {}, "Validated by"),
          h("dd", {}, latest.integrator),
          h("dt", {}, "Validated on"),
          h("dd", {}, day(latest.validated_on)),
          h("dt", {}, "Safeguarding"),
          h("dd", {}, SAFEGUARDING[latest.safeguarding]?.label ?? latest.safeguarding),
          h("dt", {}, "Safety checksum"),
          h("dd", {}, latest.safety_checksum),
        ),
      );
    }
    if (!current) {
      parts.push(
        h("div", { class: "warn" }, approved ? "This cell was edited after its last sign-off. A new validation is needed before runs on a real robot." : "A real-robot run needs an approved validation of the cell as it is now."),
      );
    }
    if (owner) parts.push(form());
    else parts.push(h("p", { class: "muted" }, "Workspace owners record the validation."));
    body.replaceChildren(...parts);
  }

  function form(): HTMLElement {
    const ref = h("input", { type: "text", maxlength: 200, required: true, placeholder: "e.g. RA-2026-014 rev B" });
    const integrator = h("input", { type: "text", maxlength: 120, required: true, placeholder: "Name and company" });
    const today = new Date();
    const local = new Date(today.getTime() - today.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
    const date = h("input", { type: "date", required: true, value: local, max: local });
    const checksum = h("input", { type: "text", maxlength: 64, required: true, autocomplete: "off", spellcheck: "false", placeholder: "Letters and digits" });
    const sure = h("input", { type: "checkbox", required: true });
    const send = h("button", { type: "submit", class: "btn btn--small btn--outline" }, "Submit for review");
    return h(
      "form",
      {
        class: "validation__form",
        onsubmit: async (e: Event) => {
          e.preventDefault();
          await busy(send, "Submitting…", async () => {
            await api("validations", {
              action: "submit",
              cellId: cell.id,
              riskAssessmentRef: ref.value,
              integrator: integrator.value,
              validatedOn: date.value,
              safetyChecksum: checksum.value,
            });
            toast("Validation submitted to Seventh Axis");
            await load();
          });
        },
      },
      h("strong", {}, "Record a validation"),
      field("Risk assessment reference", ref),
      field("Validated on site by", integrator, "The integrator who checked the cell"),
      field("Date validated", date),
      field("Controller safety checksum", checksum, "Settings → Safety on the teach pendant shows it"),
      h("label", { class: "check" }, sure, `The cell was validated on site against its risk assessment, with the safeguarding above (${SAFEGUARDING[safeguardingOf(cell.definition)].label})`),
      send,
    );
  }

  void load();
  return h("section", { class: "validation" }, h("h2", { class: "side-title" }, "Safety validation"), h("p", { class: "muted" }, "Kata doesn't certify your cell. This records who validated it, and Seventh Axis checks the record."), body);
}

/** `draft` is the cell as changed so far and not yet saved; without it, the saved cell (or a blank one). */
async function editor(root: HTMLElement, id: string | null, draft?: CellDefinition, report?: Report): Promise<void> {
  await loadRobots();
  const existing = id ? app.cells.find((c) => c.id === id) : null;
  if (id && !existing) {
    root.replaceChildren(h("p", { class: "empty" }, "That cell doesn't exist or was removed."));
    return;
  }
  const fromDemo = location.hash.includes("from=demo");
  const def: CellDefinition = structuredClone(draft ?? existing?.definition ?? (fromDemo ? { ...DEFAULT_CELL, name: "Copy of demo cell", demo: undefined } : BLANK));
  delete def.demo;
  const editable = canOperate();

  const canvasBox = h("div", { class: "stage" });
  const scene = stage(canvasBox);
  const errorsBox = h("div", { class: "issues", hidden: true });
  const warnBox = h("div", { class: "warn", hidden: true });
  const stationsBox = h("div", { class: "stations" });
  const name = h("input", { type: "text", maxlength: 80, value: def.name, disabled: !editable });
  const description = h("textarea", { rows: 2, maxlength: 400, disabled: !editable, placeholder: "e.g. Boxes arrive on a conveyor behind the robot; two pallets on either side." });
  description.value = def.description;
  const arm = h("select", { disabled: !editable }, ...ARM_MODELS.map((m) => h("option", { value: m, selected: (def.arm ?? "UR10e") === m }, `${m} · ${ARMS[m].reach * 1000} mm reach, ${ARMS[m].payload} kg`)));
  arm.addEventListener("change", () => {
    def.arm = arm.value as ArmModel;
    refresh();
  });
  // The end effector: each arm has its usual one, and either can be fitted.
  const usual = () => (ARMS[def.arm ?? "UR10e"].gripper.kind === "vacuum" ? "vacuum plate" : "two fingers");
  const gripper = h(
    "select",
    { disabled: !editable },
    h("option", { value: "", selected: !def.gripper }, `Usual for this arm (${usual()})`),
    h("option", { value: "vacuum", selected: def.gripper === "vacuum" }, "Vacuum plate"),
    h("option", { value: "fingers", selected: def.gripper === "fingers" }, "Two fingers"),
  );
  gripper.addEventListener("change", () => {
    if (gripper.value) def.gripper = gripper.value as "vacuum" | "fingers";
    else delete def.gripper;
    refresh();
  });
  arm.addEventListener("change", () => (gripper.options[0].textContent = `Usual for this arm (${usual()})`));

  // ---- Describing the cell in words -------------------------------------------------
  const say = h("textarea", {
    id: "describe",
    rows: 3,
    maxlength: 2000,
    disabled: !editable,
    placeholder: 'e.g. "Add a pallet on the left and a table with 6 billets in front", "use a UR5e with fingers" or "add a part called bracket, 80 x 40 x 120 mm, 0.5 kg"',
  });
  const sayBtn = h("button", { type: "submit", class: "btn btn--small btn--primary", disabled: !editable }, "Change the cell");
  const sayOut = h("div", { class: "describe__out" });
  const showReport = (r: Report) =>
    sayOut.replaceChildren(
      ...(r.said ? [h("p", { class: "result__reply" }, r.said)] : []),
      ...(r.applied.length ? [h("div", { class: "ok" }, h("strong", {}, "Changed, not saved yet:"), h("ul", {}, ...r.applied.map((t) => h("li", {}, t))))] : []),
      ...(r.refused.length ? [h("div", { class: "warn" }, h("strong", {}, r.applied.length ? "Part of that I couldn't do:" : "Nothing changed:"), h("ul", {}, ...r.refused.map((t) => h("li", {}, t))))] : []),
    );
  if (report) showReport(report);

  async function describe() {
    const text = say.value.trim();
    if (!text) return;
    await busy(sayBtn, "Working…", async () => {
      def.name = name.value;
      def.description = description.value;
      const { cell, errors } = validateCell(def);
      if (!cell) return showReport({ applied: [], refused: ["Fix the problems listed below first.", ...errors] });
      // The planner reads the cell as it stands on this page, saved or not.
      const state = showCell(cell);
      mode ??= await plannerMode();
      const p = await askPlanner({ instruction: text, scene: state.describe() }, mode);
      if (!p.cell_edits?.length) {
        const why = p.question ?? (p.steps.length ? "That is a job for the robot, not a change to the cell. Plan it on the Program page." : p.reply || "I didn't find a change to the cell in that.");
        return showReport({ applied: [], refused: [why] });
      }
      const r = applyCellEdits(cell, p.cell_edits);
      if (!r.applied.length) return showReport({ applied: [], refused: r.refused });
      const next: CellDefinition = { ...r.cell };
      const renamed = p.cell_edits.some((e) => e.edit === "rename" || (e.edit === "new_cell" && e.name));
      if (!renamed) next.name = cell.name;
      // Starting again keeps how the cell is guarded: that is about the site, not the layout.
      if (p.cell_edits.some((e) => e.edit === "new_cell")) {
        if (cell.safeguarding) next.safeguarding = cell.safeguarding;
        if (cell.scanner) next.scanner = cell.scanner;
      }
      // A description someone wrote stays; one Kata wrote is rewritten for the new layout.
      if (cell.description && cell.description !== describeCell(cell)) next.description = cell.description;
      await editor(root, id, next, { said: p.reply, applied: r.applied, refused: r.refused });
    });
  }
  say.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void describe();
    }
  });
  const sayForm = h(
    "form",
    {
      class: "ask-form describe",
      onsubmit: (e: Event) => {
        e.preventDefault();
        void describe();
      },
    },
    h("label", { class: "field__label", for: "describe" }, "Describe the cell, or a change to it"),
    say,
    h("div", { class: "ask-form__row" }, h("span", { class: "muted" }, "Stations go where the arm can reach and work them. Nothing is saved until you save the cell."), sayBtn),
    sayOut,
  );

  // ---- The cell's own parts, signals and waypoints ----------------------------------------
  const vocabBox = h("div", { class: "vocab" });
  function renderVocab() {
    const line = (text: string, remove: () => void) => {
      const x = h("button", { type: "button", class: "linklike danger", disabled: !editable }, "Remove");
      x.addEventListener("click", () => {
        remove();
        renderVocab();
        renderStations();
        refresh();
      });
      return h("li", {}, h("span", {}, text), editable ? x : null);
    };
    const parts = Object.entries(def.parts ?? {}).map(([kind, p]) =>
      line(`${kind.replace(/_/g, " ")} · ${mm(p.w)} × ${mm(p.h)} × ${mm(p.d)} mm · ${p.kg} kg${p.shape === "cylinder" ? " · round" : ""}`, () => {
        delete def.parts![kind];
        def.objects = def.objects.filter((o) => o.kind !== kind);
        for (const st of def.stations) st.accepts = st.accepts.filter((k) => k !== kind);
      }),
    );
    const signals = (def.signals ?? []).map((g) =>
      line(`${g.name.replace(/_/g, " ")} · ${g.dir === "in" ? "input" : "output"} ${g.pin}${g.means ? ` · on for a ${selectorText(g.means)}` : ""}`, () => {
        def.signals = def.signals!.filter((x) => x !== g);
      }),
    );
    const waypoints = (def.waypoints ?? []).map((w) =>
      line(`${w.name.replace(/_/g, " ")} · ${w.at.map(mm).join(", ")} mm`, () => {
        def.waypoints = def.waypoints!.filter((x) => x !== w);
      }),
    );
    const group = (title: string, rows: HTMLElement[], hint: string) => h("div", { class: "vocab__group" }, h("strong", {}, title), rows.length ? h("ul", {}, ...rows) : h("p", { class: "muted" }, hint));
    vocabBox.replaceChildren(
      group("Parts", parts, 'Boxes, crates and billets are built in. For your own, describe it above: "add a part called bracket, 80 x 40 x 120 mm, 0.5 kg".'),
      group("Signals", signals, 'None yet. Describe one above: "add an input called door_open on pin 3" or "add an output called lamp".'),
      group("Waypoints", waypoints, 'None yet. Describe one above: "add a waypoint called safe at 400, 300, 200 mm".'),
    );
  }

  const guarding = h("select", { disabled: !editable }, ...SAFEGUARDING_KINDS.map((g) => h("option", { value: g, selected: safeguardingOf(def) === g }, SAFEGUARDING[g].label)));
  const guardingField = field("Safeguarding", guarding, SAFEGUARDING[safeguardingOf(def)].help);
  // Scanner cells: the figures ISO 13855 sizes the fields from, and the worked result.
  const scannerBox = h("div", { class: "scanner" });
  const scannerInputs: [keyof ScannerSettings, string, string][] = [
    ["stopTimeMs", "Robot stopping time (ms)", "The stopping-time limit in the controller's safety configuration."],
    ["responseMs", "Scanner response time (ms)", "From the scanner's datasheet."],
    ["planeHeightMm", "Scanning plane height (mm)", "Above the floor, 0 to 1000."],
    ["slowMarginMm", "Reduced-speed field beyond it (mm)", "How much earlier the arm slows down."],
  ];
  function renderScanner() {
    if (safeguardingOf(def) !== "scanner") return scannerBox.replaceChildren();
    const s = scannerSettings(def);
    const sep = separation(def, ARMS[def.arm ?? "UR10e"]);
    const fields = scannerInputs.map(([key, label, hint]) => {
      const [lo, hi] = SCANNER_LIMITS[key];
      const input = h("input", { type: "number", min: lo, max: hi, step: 1, value: s[key], disabled: !editable });
      input.addEventListener("change", () => {
        const v = Number(input.value);
        def.scanner = { ...def.scanner, [key]: Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : SCANNER_DEFAULTS[key] };
        renderScanner();
      });
      return field(label, input, def.scanner?.[key] === undefined ? `${hint} Assumed: replace it with this cell's value.` : hint);
    });
    scannerBox.replaceChildren(
      ...fields,
      h(
        "p",
        { class: "scanner__result" },
        `ISO 13855: S = 1600 mm/s × ${sep.T.toFixed(2)} s + ${(sep.C * 1000).toFixed(0)} mm = ${(sep.S * 1000).toFixed(0)} mm beyond the arm's reach and tool. ` +
          `Protective stop field to ${sep.stop.toFixed(2)} m from the base, reduced speed to ${sep.slow.toFixed(2)} m.`,
      ),
      sep.assumed ? h("div", { class: "warn" }, "Some figures are assumptions. Use the cell's own before relying on these distances.") : h("span", {}),
    );
  }
  guarding.addEventListener("change", () => {
    def.safeguarding = guarding.value as Safeguarding;
    guardingField.querySelector(".field__hint")!.textContent = SAFEGUARDING[def.safeguarding].help;
    renderScanner();
  });
  renderScanner();
  const saveBtn = h("button", { type: "button", class: "btn btn--small btn--primary" }, existing ? "Save changes" : "Save cell");
  const robotPick = h("select", { "aria-label": "Robot to measure with" });

  // Measuring with the live robot.
  const onlineRobots = app.robots.filter(online);
  robotPick.replaceChildren(
    ...(onlineRobots.length ? onlineRobots.map((r) => h("option", { value: r.id }, r.name)) : [h("option", { value: "" }, "No robot online")]),
  );
  if (onlineRobots[0]) void watch(onlineRobots[0].id);
  robotPick.addEventListener("change", () => void watch(robotPick.value || null));

  let timer = 0;
  const refresh = () => {
    clearTimeout(timer);
    timer = window.setTimeout(preview, 150);
  };

  function preview() {
    def.name = name.value;
    def.description = description.value;
    const { cell, errors } = validateCell(def);
    errorsBox.hidden = !errors.length;
    errorsBox.replaceChildren(h("strong", {}, "Fix these to save:"), h("ul", {}, ...errors.map((e) => h("li", {}, e))));
    saveBtn.disabled = !editable || !cell;
    if (!cell) return;
    showCell(cell);
    // Reach: the gripper must be able to stand over every slot, pointing down.
    const far: string[] = [];
    for (const st of cell.stations) {
      const bad = stationSlots(st).filter(([x, z]) => !solveIK({ x, y: st.surface + KINDS.box.h + 0.05, z, yaw: 0 })).length;
      if (bad) far.push(`${st.label}: ${bad} of ${stationSlots(st).length} slots are out of the ${cell.arm ?? "UR10e"}'s reach.`);
    }
    warnBox.hidden = !far.length;
    warnBox.replaceChildren(h("strong", {}, "Reach:"), h("ul", {}, ...far.map((f) => h("li", {}, f))));
  }

  function renderStations() {
    stationsBox.replaceChildren(...def.stations.map((st, i) => stationEditor(st, i)));
  }

  function stationEditor(st: StationDef, index: number): HTMLElement {
    const num = (value: number, set: (v: number) => void, step = 0.01, min?: number, max?: number) => {
      const el = h("input", { type: "number", step, value: Number(value.toFixed(3)), disabled: !editable, ...(min !== undefined ? { min } : {}), ...(max !== undefined ? { max } : {}) });
      el.addEventListener("input", () => {
        const v = Number(el.value);
        if (Number.isFinite(v)) {
          set(v);
          refresh();
        }
      });
      return el;
    };
    const kind = h("select", { disabled: !editable }, ...(Object.keys(KIND_LABELS) as StationKind[]).map((k) => h("option", { value: k, selected: k === st.kind }, KIND_LABELS[k])));
    kind.addEventListener("change", () => {
      const k = kind.value as StationKind;
      delete st.slots;
      delete st.wallTop;
      Object.assign(st, { ...DEFAULTS[k], center: st.center });
      def.objects = def.objects.filter((o) => o.location !== st.id || st.accepts.includes(o.kind));
      renameObjects();
      renderStations();
      refresh();
    });
    const label = h("input", { type: "text", value: st.label, maxlength: 40, disabled: !editable });
    const idInput = h("input", { type: "text", value: st.id, maxlength: 32, disabled: !editable, pattern: "[a-z][a-z0-9_]*" });
    label.addEventListener("input", () => {
      st.label = label.value;
      refresh();
    });
    idInput.addEventListener("change", () => {
      const old = st.id;
      st.id = idInput.value.trim().toLowerCase();
      for (const o of def.objects) if (o.location === old) o.location = st.id;
      refresh();
    });
    const accepts = h(
      "span",
      { class: "checks" },
      ...([...Object.keys(BUILTIN_KINDS), ...Object.keys(def.parts ?? {})] as ObjectKind[]).map((k) => {
        const box = h("input", { type: "checkbox", checked: st.accepts.includes(k), disabled: !editable });
        box.addEventListener("change", () => {
          st.accepts = box.checked ? [...st.accepts, k] : st.accepts.filter((a) => a !== k);
          if (!box.checked) def.objects = def.objects.filter((o) => o.location !== st.id || o.kind !== k);
          renderStations();
          refresh();
        });
        return h("label", { class: "check" }, box, k.replace(/_/g, " "));
      }),
    );
    const grid = st.grid ?? [1, 1];
    if (st.slots) delete st.grid;

    // What starts on this station: so many of one part it accepts.
    const here = def.objects.filter((o) => o.location === st.id);
    const fill = h("input", { type: "number", min: 0, max: 200, step: 1, value: here.length, disabled: !editable });
    const startKind = h("select", { disabled: !editable || !st.accepts.length, "aria-label": "Part" }, ...st.accepts.map((k) => h("option", { value: k, selected: here[0]?.kind === k }, k.replace(/_/g, " "))));
    const colour = h("select", { disabled: !editable, "aria-label": "Box colour" }, ...COLOURS.map((c) => h("option", { value: c, selected: here[0]?.color === c }, c)));
    const showColour = () => (colour.hidden = startKind.value !== "box");
    showColour();
    const applyFill = () => {
      showColour();
      def.objects = def.objects.filter((o) => o.location !== st.id);
      const slots = stationSlots(st).length;
      const part = startKind.value;
      const n = part ? Math.max(0, Math.min(Number(fill.value) || 0, slots * st.maxLayers)) : 0;
      fill.value = String(n);
      for (let i = 0; i < n; i++) {
        def.objects.push({ id: "", kind: part, ...(part === "box" ? { color: colour.value as Color } : {}), location: st.id, slot: i % slots, layer: Math.floor(i / slots) });
      }
      renameObjects();
      refresh();
    };
    fill.addEventListener("change", applyFill);
    startKind.addEventListener("change", applyFill);
    colour.addEventListener("change", applyFill);

    // Conveyors the robot runs: which output drives the belt and what sees the next box.
    let ioRow: HTMLElement | null = null;
    if (st.kind === "conveyor") {
      const belt = h(
        "select",
        { disabled: !editable, "aria-label": "Belt output" },
        h("option", { value: "" }, "Not controlled by the robot"),
        ...[2, 3, 4, 5, 6, 7].map((n) => h("option", { value: n, selected: st.io?.belt === n }, `Digital output ${n}`)),
      );
      const sensor = h(
        "select",
        { disabled: !editable || !st.io, "aria-label": "Box sensor" },
        h("option", { value: "bridge", selected: st.io?.sensor === "bridge" }, "Simulated by the bridge (URSim)"),
        ...[0, 2, 3, 4, 5, 6, 7].map((n) => h("option", { value: n, selected: st.io?.sensor === n }, `Digital input ${n}`)),
      );
      const apply = () => {
        if (!belt.value) delete st.io;
        else st.io = { belt: Number(belt.value), sensor: sensor.value === "bridge" ? "bridge" : Number(sensor.value) };
        sensor.disabled = !editable || !st.io;
        refresh();
      };
      belt.addEventListener("change", apply);
      sensor.addEventListener("change", apply);
      ioRow = h(
        "div",
        { class: "station__grid" },
        field("Belt output", belt, "Outputs 0 and 1 are the gripper and CNC"),
        field("Box sensor", sensor, "Sees a box at slot 1, the pick position"),
      );
    }

    const measure = h("button", { type: "button", class: "btn btn--small btn--outline", disabled: !editable }, "Use robot position");
    measure.addEventListener("click", () => {
      if (!fresh() || !live.state) {
        toast("No live robot. Start its bridge, then pick it above.", "bad");
        return;
      }
      // The gripper tip, in the cell's frame (the Studio uses the same 160 mm tool).
      const tip = forward(live.state.q as Joints);
      setCenter(st, [Number(tip.x.toFixed(3)), Number(tip.z.toFixed(3))]);
      st.surface = Number(Math.max(FLOOR_Y, tip.y).toFixed(3));
      renderStations();
      refresh();
      toast(`${st.label}: centre and surface set from the gripper tip`);
    });
    const remove = h("button", { type: "button", class: "linklike danger", disabled: !editable }, "Remove station");
    remove.addEventListener("click", () => {
      def.stations.splice(index, 1);
      def.objects = def.objects.filter((o) => o.location !== st.id);
      renderStations();
      refresh();
    });

    return h(
      "fieldset",
      { class: "station" },
      h("legend", {}, `${index + 1}. ${st.label || KIND_LABELS[st.kind]}`),
      h("div", { class: "station__grid" }, field("Kind", kind), field("Label", label), field("Id", idInput, "The planner's name for it")),
      h(
        "div",
        { class: "station__grid" },
        field("Centre x (m)", num(st.center[0], (v) => setCenter(st, [v, st.center[1]]), 0.01, -3, 3), "+ is the robot's right"),
        field("Centre z (m)", num(st.center[1], (v) => setCenter(st, [st.center[0], v]), 0.01, -3, 3), "+ is in front"),
        field("Surface height (m)", num(st.surface, (v) => (st.surface = v), 0.01, FLOOR_Y, 1.2), `Robot base is 0; floor is ${FLOOR_Y}`),
      ),
      h(
        "div",
        { class: "station__grid" },
        field("Width x (m)", num(st.size[0], (v) => (st.size = [v, st.size[1]]), 0.01, 0.1, 4)),
        field("Depth z (m)", num(st.size[1], (v) => (st.size = [st.size[0], v]), 0.01, 0.1, 4)),
        st.slots
          ? field("Slots", h("span", { class: "muted" }, `${st.slots.length} fixed slots`))
          : field(
              "Slot grid",
              h(
                "span",
                { class: "pair-inputs" },
                num(grid[0], (v) => (st.grid = [Math.round(v), (st.grid ?? grid)[1]]), 1, 1, 12),
                "×",
                num(grid[1], (v) => (st.grid = [(st.grid ?? grid)[0], Math.round(v)]), 1, 1, 12),
              ),
            ),
        field("Layers", num(st.maxLayers, (v) => (st.maxLayers = Math.round(v)), 1, 1, 12)),
      ),
      h("div", { class: "station__grid" }, field("Accepts", accepts), field("Starts with", h("span", { class: "pair-inputs" }, fill, startKind, colour))),
      ioRow,
      editable ? h("div", { class: "row" }, measure, remove) : null,
    );
  }

  /** Object ids follow their station: infeed_1, infeed_2, … */
  function renameObjects() {
    const seen = new Map<string, number>();
    def.objects = def.objects.map((o: ObjectState) => {
      const n = (seen.get(o.location) ?? 0) + 1;
      seen.set(o.location, n);
      return { ...o, id: `${o.location}_${n}`.slice(0, 32) };
    });
  }

  const add = h("select", { disabled: !editable, "aria-label": "Add a station" }, h("option", { value: "" }, "Add a station…"), ...(Object.keys(KIND_LABELS) as StationKind[]).map((k) => h("option", { value: k }, KIND_LABELS[k])));
  add.addEventListener("change", () => {
    const k = add.value as StationKind;
    if (!k) return;
    const taken = new Set(def.stations.map((s) => s.id));
    let n = 1;
    while (taken.has(`${k}_${n}`)) n++;
    const station = { id: `${k}_${n}`, label: `${KIND_LABELS[k].replace(" (CNC)", "")} ${n}` };
    add.value = "";
    // Laid out like a described one: where the arm can reach and work it, clear of the others.
    def.name = name.value;
    def.description = description.value;
    const { cell } = validateCell(def);
    const placed = cell ? applyCellEdits(cell, [{ edit: "add_station", kind: k, ...station }]) : null;
    if (placed?.applied.length) {
      void editor(root, id, { ...placed.cell, name: def.name, description: def.description || placed.cell.description }, { applied: placed.applied, refused: placed.refused });
      return;
    }
    // No room found (or the cell has problems to fix first): put it in front, to be moved by hand.
    def.stations.push({ ...station, center: [0, 0.7], ...DEFAULTS[k] });
    if (placed?.refused.length) toast(`${placed.refused[0]}. It is in front of the robot for now: move it to where it fits.`, "bad");
    renderStations();
    refresh();
  });

  saveBtn.addEventListener("click", () =>
    busy(saveBtn, "Saving…", async () => {
      def.name = name.value;
      def.description = description.value;
      const { cell, errors } = validateCell(def);
      if (!cell) throw new Error(errors.join(" "));
      const row = { name: cell.name, definition: cell, updated_by: app.user!.id, updated_at: new Date().toISOString() };
      const { data, error } = existing
        ? await db.from("cells").update(row).eq("id", existing.id).select("id").single()
        : await db.from("cells").insert({ ...row, org_id: app.org!.id }).select("id").single();
      if (error) throw new Error(error.message);
      toast("Cell saved");
      location.hash = `#/cells/${data.id}`;
    }),
  );
  const del = existing && isOwner() ? h("button", { type: "button", class: "linklike danger" }, "Delete cell") : null;
  del?.addEventListener("click", async () => {
    if (!confirm(`Delete ${existing!.name}? Programs made for it stay in the log.`)) return;
    const { error } = await db.from("cells").delete().eq("id", existing!.id);
    if (error) toast(error.message, "bad");
    else location.hash = "#/cells";
  });

  name.addEventListener("input", refresh);
  description.addEventListener("input", refresh);

  root.replaceChildren(
    h(
      "section",
      { class: "editor" },
      h("section", { class: "viewport", "aria-label": "Cell" }, viewBar([], [h("span", { class: "status status--twin" }, "Digital twin · cell layout")]), canvasBox),
      h(
        "div",
        { class: "editor__side" },
        h("a", { href: "#/cells", class: "back" }, "← All cells"),
        editable ? sayForm : null,
        field("Cell name", name),
        field("Description for the planner", description, "One or two sentences about the layout."),
        field("Arm", arm, "Reach and payload are checked against this arm, and its programs only run on robots of the same model."),
        field("Gripper", gripper, "A vacuum plate lifts by the top face; fingers close on the sides and need room round the part."),
        guardingField,
        scannerBox,
        h("div", { class: "measure" }, h("span", {}, "Measure with"), robotPick),
        stationsBox,
        editable ? add : null,
        h("h2", { class: "side-title" }, "Parts, signals and waypoints"),
        vocabBox,
        warnBox,
        errorsBox,
        editable ? h("div", { class: "row" }, saveBtn, del) : null,
        existing ? h("p", { class: "muted" }, "Editing the cell after sign-off needs a new validation.") : null,
        existing ? validationSection(existing, isOwner()) : null,
      ),
    ),
  );
  void scene;
  renderVocab();
  renderStations();
  preview();
}
