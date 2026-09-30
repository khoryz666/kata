// The contract between the Studio, the planner API and the offline planner.
// The planner only decides *what* moves *where*; the Studio owns all geometry.

export type Lang = "en" | "ms" | "zh";
export type Color = "red" | "blue" | "yellow" | "green";

export interface SceneObject {
  id: string;
  kind: "box";
  color: Color;
  size_mm: [number, number, number];
  at: string;
  /** Stack position at that location; layer 0 sits on the surface. */
  slot?: number;
  layer?: number;
}

export interface SceneLocation {
  id: string;
  kind: "conveyor" | "pallet" | "bin";
  label: string;
  slots: number;
  max_layers: number;
  /** Boxes currently stacked in each slot. */
  fill?: number[];
}

export interface SceneDescription {
  cell: string;
  robot: { name: string; reach_mm: number; payload_kg: number };
  locations: SceneLocation[];
  objects: SceneObject[];
}

export type Step =
  | { op: "home" }
  | { op: "pick"; object: string }
  | { op: "place"; location: string; slot?: number }
  | { op: "wait"; seconds: number };

export interface Plan {
  reply: string;
  language: Lang;
  question: string | null;
  steps: Step[];
  max_speed_mm_s: number;
  source: "ai" | "offline";
}

export interface PlanRequest {
  instruction: string;
  scene: SceneDescription;
  history?: { role: "user" | "assistant"; text: string }[];
}

export const SPEED_LIMITS = { min: 50, max: 1000, default: 500 } as const;

// JSON Schema handed to the model as its response format.
export const PLAN_JSON_SCHEMA = {
  type: "object",
  properties: {
    reply: { type: "string", description: "One or two short sentences to the operator, in their language." },
    language: { type: "string", enum: ["en", "ms", "zh"] },
    question: {
      type: ["string", "null"],
      description: "A clarifying question when the instruction is ambiguous, unsafe or impossible; otherwise null.",
    },
    steps: {
      type: "array",
      items: {
        type: "object",
        properties: {
          op: { type: "string", enum: ["home", "pick", "place", "wait"] },
          object: { type: "string", description: "Object id, for pick." },
          location: { type: "string", description: "Location id, for place." },
          slot: {
            type: "integer",
            minimum: 0,
            description: "Optional slot index for place. Boxes placed in the same slot stack on top of each other.",
          },
          seconds: { type: "number", description: "Duration, for wait." },
        },
        required: ["op"],
      },
    },
    max_speed_mm_s: { type: "integer", minimum: SPEED_LIMITS.min, maximum: SPEED_LIMITS.max },
  },
  required: ["reply", "language", "question", "steps", "max_speed_mm_s"],
} as const;

/**
 * Checks a raw plan against the scene and makes it safe to execute: unknown ids,
 * picks while already holding something and places with an empty gripper are
 * dropped, and a box is never left hanging in the gripper at the end.
 */
export function validatePlan(raw: unknown, scene: SceneDescription, source: Plan["source"]): Plan {
  const input = (raw ?? {}) as Record<string, unknown>;
  const objectIds = new Set(scene.objects.map((o) => o.id));
  const locations = new Map(scene.locations.map((l) => [l.id, l]));

  const language: Lang = input.language === "ms" || input.language === "zh" ? input.language : "en";
  const speed = Number(input.max_speed_mm_s);
  const steps: Step[] = [];
  let holding: string | null = null;
  const moved = new Set<string>();

  for (const s of Array.isArray(input.steps) ? input.steps : []) {
    const step = (s ?? {}) as Record<string, unknown>;
    if (step.op === "home") {
      if (holding === null) steps.push({ op: "home" });
    } else if (step.op === "pick" && typeof step.object === "string" && objectIds.has(step.object)) {
      if (holding === null && !moved.has(step.object)) {
        steps.push({ op: "pick", object: step.object });
        holding = step.object;
      }
    } else if (step.op === "place" && typeof step.location === "string" && locations.has(step.location)) {
      if (holding !== null) {
        const loc = locations.get(step.location)!;
        const slot = Number(step.slot);
        const place: Step = { op: "place", location: step.location };
        if (Number.isInteger(slot) && slot >= 0 && slot < loc.slots) place.slot = slot;
        steps.push(place);
        moved.add(holding);
        holding = null;
      }
    } else if (step.op === "wait") {
      const seconds = Number(step.seconds);
      if (Number.isFinite(seconds) && seconds > 0) steps.push({ op: "wait", seconds: Math.min(seconds, 30) });
    }
  }
  if (holding !== null) {
    steps.splice(steps.map((s) => s.op).lastIndexOf("pick"), 1);
  }
  if (steps.some((s) => s.op !== "home") && steps[steps.length - 1].op !== "home") steps.push({ op: "home" });

  return {
    reply: typeof input.reply === "string" ? input.reply.trim().slice(0, 600) : "",
    language,
    question: typeof input.question === "string" && input.question.trim() ? input.question.trim().slice(0, 400) : null,
    steps: steps.slice(0, 80),
    max_speed_mm_s: Number.isFinite(speed)
      ? Math.round(Math.min(SPEED_LIMITS.max, Math.max(SPEED_LIMITS.min, speed)))
      : SPEED_LIMITS.default,
    source,
  };
}
