// A cell's definition as stored (jsonb), hashed: a safety validation is bound to it, so
// editing the cell after sign-off needs a new validation (api/validations.ts, api/approve.ts).

import { sha256 } from "../../src/shared/approval.js";

export const cellHash = (definition: unknown): string => sha256(JSON.stringify(definition));
