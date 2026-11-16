import { join } from "node:path";

import type { WorkspaceModuleInfra } from "@open-workspace/core/alchemy";

import { BOOKING_PATH, CALENDAR_MODULE } from "./shared/module";

/**
 * The calendar's Alchemy half, listed in
 * `OpenWorkspace({ modules: [Email(), Calendar()] })`: where its Worker
 * code, migrations and browser app are, and the public /book prefix the
 * Worker serves before static assets. Its rows live in the workspace's D1
 * database, so it declares no resources of its own.
 */
export function Calendar(): WorkspaceModuleInfra {
  return {
    name: CALENDAR_MODULE,
    server: { entry: join(import.meta.dirname, "index.ts") },
    routes: [BOOKING_PATH],
    migrations: join(import.meta.dirname, "migrations"),
    client: { entry: join(import.meta.dirname, "src", "client.tsx") },
  };
}
