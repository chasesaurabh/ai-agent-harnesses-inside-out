import { mkdtempSync } from "node:fs";
import { resolve, join } from "node:path";
import { tmpdir } from "node:os";
import {
  memoryDemo,
  planningDemo,
  portableDemo,
  workspaceDemo,
} from "./demos.ts";
import { mcpDemo } from "./mcp-client.ts";
import { capacityDemo } from "./capacity.ts";

const [lab, parent] = process.argv.slice(2);
if (lab === "planning") console.log(JSON.stringify(planningDemo(), null, 2));
else if (lab === "mcp") console.log(JSON.stringify(await mcpDemo(), null, 2));
else if (lab === "workspace" || lab === "memory" || lab === "portable" || lab === "capacity") {
  const directory = mkdtempSync(
    join(parent ? resolve(parent) : tmpdir(), "museum-" + lab + "-"),
  );
  const exercise = {
    capacity: capacityDemo,
    memory: memoryDemo,
    workspace: workspaceDemo,
    portable: portableDemo,
  }[lab];
  console.log(JSON.stringify({ directory, ...exercise(directory) }, null, 2));
} else {
  console.error(
    "Usage: npm run field -- planning|memory|workspace|mcp|portable|capacity [existing parent directory]",
  );
  process.exitCode = 2;
}
