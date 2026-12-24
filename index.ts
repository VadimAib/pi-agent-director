/** Extension entry point. `package.json` -> `pi.extensions` points here; `src/index.ts`
 *  holds the factory and all wiring. This file only re-exports so the host can load the
 *  checkout with `pi -ne -e ./index.ts`.
 */

import directorExtension from "./src/index.ts";
import { MAX_COST_FLAG, MAX_TOKENS_FLAG, formatCost, type BriefOutcome } from "./src/index.ts";

export default directorExtension;
export { MAX_COST_FLAG, MAX_TOKENS_FLAG, formatCost, type BriefOutcome };
