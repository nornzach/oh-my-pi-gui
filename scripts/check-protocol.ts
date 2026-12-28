import * as path from "node:path";
import { $, Glob } from "bun";
import { POST_PATHS, VALID_PATHS } from "../src/main/stats-client";
import { BOT_HOST_APP_VERSION } from "../src/shared/bot-host-version";
import { checkStatsRoutes, isStatsConsumer, parseStatsRoutes, rendererStatsPaths } from "./protocol/stats-routes";

const guiPkg = (await Bun.file(path.join(import.meta.dir, "../package.json")).json()) as { version: string };
if (BOT_HOST_APP_VERSION !== guiPkg.version) {
	console.error(
		`bot-host version drift: src/shared/bot-host-version.ts (${BOT_HOST_APP_VERSION}) !== package.json (${guiPkg.version})`,
	);
	process.exit(1);
}

const root = path.resolve(import.meta.dir, "../../..");
if (!(await Bun.file(path.join(root, "packages/coding-agent/src/modes/rpc/rpc-types.ts")).exists())) {
	throw new Error(
		"Protocol verification requires the adjacent coding-agent source used to build the bundled sidecar.",
	);
}
// Not named tsconfig.json: Vite would load it for every file in protocol/, and its
// monorepo `extends` cannot resolve in a standalone GUI checkout.
await $`bun ${path.join(import.meta.dir, "sync-provider-contract.ts")} --check`;
const result =
	await $`${path.join(root, "node_modules/.bin/tsc")} -p ${path.join(import.meta.dir, "protocol/tsconfig.protocol.json")} --noEmit`.nothrow();

const rendererDir = path.join(import.meta.dir, "../src/renderer");
const rendererPaths: string[] = [];
for await (const file of new Glob("**/*.{ts,tsx}").scan(rendererDir)) {
	if (/\.test\.tsx?$/.test(file)) continue;
	const source = await Bun.file(path.join(rendererDir, file)).text();
	if (!isStatsConsumer(source)) continue;
	rendererPaths.push(...rendererStatsPaths(source));
}
const routeErrors = checkStatsRoutes(
	parseStatsRoutes(await Bun.file(path.join(root, "packages/stats/src/server.ts")).text()),
	{ validPaths: Object.keys(VALID_PATHS), postPaths: Object.keys(POST_PATHS), rendererPaths },
);
for (const error of routeErrors) console.error(`stats contract: ${error}`);

process.exitCode = result.exitCode || (routeErrors.length > 0 ? 1 : 0);
