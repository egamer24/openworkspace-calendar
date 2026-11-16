import { demoSeed, devWorkspaceStack } from "@open-workspace/core/dev";
import { Email } from "@open-workspace/email/alchemy";

import { Calendar } from "./alchemy.ts";

/**
 * The workspace on your machine with core's demo (`bun run dev`): no
 * Cloudflare account, the demo sign-in, mail, and the calendar at
 * /calendar with a booking page under /book.
 */
const { stack, stackName } = devWorkspaceStack({
  stack: "CalendarModuleDev",
  modules: [Email(), Calendar()],
  seed: [demoSeed],
  port: Number(process.env.PORT ?? 5191),
});

export { stackName };

export default stack;
