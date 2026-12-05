/**
 * The worker `ream mcp:serve` starts: `node worker-main.js <tools.json>`.
 * See `worker.ts` for the protocol.
 */

import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { startWorker } from "./worker.js";

const main = process.argv[1];
if (main !== undefined && import.meta.url === pathToFileURL(main).href) {
	await startWorker(process.argv[2], {
		readFile: (path) => readFile(path, "utf8"),
		process,
	});
	// The application may hold handles open (a database pool): the session is over.
	process.exit();
}
