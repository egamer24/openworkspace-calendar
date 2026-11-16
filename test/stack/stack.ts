import path from "node:path";

import { testWorkspaceStack } from "@open-workspace/core/testing";

import { Calendar } from "../../alchemy.ts";

/** Core and this module, wrapped by worker.ts. The calendar needs no mail module. */
export const { stack, stackName } = testWorkspaceStack({
  stack: "CalendarModuleTest",
  wrap: { entry: path.join(import.meta.dirname, "worker.ts") },
  modules: [Calendar()],
});
