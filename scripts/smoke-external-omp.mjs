/**
 * Smoke test for the GUI's external-runtime path: drives a REAL omp binary
 * over the official stdio RPC protocol (rpc-ui) with an isolated profile, and
 * verifies the core loop the GUI depends on — handshake, v2 negotiation,
 * session create/resume, transcript page, model list, ask opt-in, abort — plus
 * the fresh-spawn `autoResume:false` overlay. No model requests are made.
 *
 * Usage: node scripts/smoke-external-omp.mjs [path-to-omp]   (default: `omp` on PATH)
 * Env: OMP_BIN overrides the binary.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const binary = process.argv[2] ?? process.env.OMP_BIN ?? "omp";
const root = mkdtempSync(join(tmpdir(), "omp-gui-external-smoke-"));
// NOTE: HOME stays real — omp resolves its own installed runtime components
// (e.g. the autocomplete-runtime) under ~/.omp/local. Isolation comes from
// --profile (sessions/auth/settings/caches), PI_CONFIG_DIR / PI_CODING_AGENT_DIR
// (config + agent data), and --no-extensions/--no-skills/--no-rules (plugins,
// skills, and rules files). User sessions and scheduled tasks are never read.
const configDir = mkdtempSync(join(root, "config-"));
const agentDir = mkdtempSync(join(root, "agent-"));
// `--profile` takes a NAME (isolated profile), not a directory. A fixed,
// valid name is fresh every run because the agent dir above is a fresh temp.
const profileName = "omp-gui-smoke";

let failures = 0;
function ok(cond, label, detail = "") {
	if (cond) console.log(`  PASS ${label}`);
	else {
		failures++;
		console.error(`  FAIL ${label}${detail ? ` — ${detail}` : ""}`);
	}
}

/** Spawn one rpc-ui process, returning a small promise-based protocol handle. */
function run(extraArgs = []) {
	return new Promise((resolve, reject) => {
		const child = spawn(
			binary,
			[
				"--mode",
				"rpc-ui",
				"--profile",
				profileName,
				// No user extensions/skills/rules: the smoke must not load the
				// developer's own plugins, scheduled tasks, or dotfiles.
				"--no-extensions",
				"--no-skills",
				"--no-rules",
				...extraArgs,
			],
			{
				stdio: ["pipe", "pipe", "pipe"],
				env: {
					...process.env,
					// Config and agent data isolated; HOME stays real so omp's own
					// installed runtime components resolve (see note above).
					PI_CONFIG_DIR: configDir,
					PI_CODING_AGENT_DIR: agentDir,
					OMP_PROFILE: "",
					PI_PROFILE: "",
					PI_NO_PTY: "1",
					PI_NOTIFICATIONS: "off",
					// Remove any dev override the shell may carry; this exercises
					// the external path alone.
					OMP_BUNDLED_OMP: "",
					OMP_SIDECAR: "",
					ELECTRON_RUN_AS_NODE: "",
				},
				windowsHide: true,
			},
		);
		const pending = new Map();
		let nextId = 0;
		const frames = [];
		let ready = null;
		let stderr = "";
		const send = frame => child.stdin.write(`${JSON.stringify(frame)}\n`);
		const command = (cmd, timeoutMs = 15000) => {
			const id = `smoke-${++nextId}`;
			const promise = new Promise(res => pending.set(id, res));
			const timer = setTimeout(() => {
				pending.delete(id);
				res({ timeout: true });
			}, timeoutMs);
			send({ ...cmd, id });
			return promise.finally(() => clearTimeout(timer));
		};
		createInterface({ input: child.stdout }).on("line", line => {
			const frame = JSON.parse(line);
			frames.push(frame);
			if (frame.type === "ready") ready = frame;
			if (frame.type === "response" && frame.id && pending.has(frame.id)) {
				const res = pending.get(frame.id);
				pending.delete(frame.id);
				res(frame);
			}
		});
		child.stderr.on("data", chunk => {
			stderr += chunk.toString();
		});
		const exit = new Promise(res => child.on("exit", code => res(code)));
		child.on("error", reject);
		const waitReady = () =>
			new Promise((res, rej) => {
				const deadline = setTimeout(() => rej(new Error("ready timeout")), 30_000);
				const iv = setInterval(() => {
					if (ready) {
						clearInterval(iv);
						clearTimeout(deadline);
						res(ready);
					}
				}, 10);
			});
		resolve({ child, send, command, waitReady, frames, exit, get stderr() { return stderr; } });
	});
}

async function close(proc) {
	proc.child.stdin.end();
	const killTimer = setTimeout(() => proc.child.kill("SIGKILL"), 10_000);
	const code = await proc.exit;
	clearTimeout(killTimer);
	return code;
}

async function main() {
	console.log(`external-omp smoke: ${binary}`);
	console.log(`isolated profile: ${profileName} (config=${configDir}, agent=${agentDir})`);

	// Phase A: create a session so a later fresh spawn has something to (not) resume.
	const a = await run([]);
	let readyA;
	try {
		readyA = await a.waitReady();
	} catch {
		ok(false, "phase A reach ready", a.stderr);
		process.exit(1);
	}
	ok(Array.isArray(readyA.supportedProtocolVersions), "phase A ready advertises supportedProtocolVersions");
	const newA = await a.command({ type: "new_session" });
	ok(newA.success === true, "new_session succeeds", JSON.stringify(newA));
	const stateA = await a.command({ type: "get_state" });
	ok(stateA.success === true, "get_state succeeds (A)");
	const sessionFileA = stateA.data?.sessionFile ?? null;
	const codeA = await close(a);
	ok(codeA === 0, `phase A clean exit (code ${codeA})`);

	// Phase B: fresh spawn with the overlay the GUI writes for fresh tabs.
	const overlay = join(root, "overlay.yml");
	writeFileSync(overlay, "autoResume: false\n");
	const b = await run(["--config", overlay]);
	const readyB = await b.waitReady();
	ok(Array.isArray(readyB.supportedProtocolVersions), "phase B ready advertises supportedProtocolVersions");
	ok(readyB.maxFrameBytes === 1048576, "ready.maxFrameBytes == 1 MiB");
	ok(readyB.supportedProtocolVersions.includes(2), "ready advertises v2");

	const negotiated = await b.command({ type: "negotiate_protocol", protocolVersion: 2 });
	ok(negotiated.success === true, "negotiate_protocol v2 succeeds", JSON.stringify(negotiated));

	const stateB = await b.command({ type: "get_state" });
	ok(stateB.success === true, "get_state succeeds (B)");
	const sessionFileB = stateB.data?.sessionFile ?? null;
	ok(
		sessionFileB !== sessionFileA,
		"fresh overlay suppresses autoResume (session differs)",
		`A=${sessionFileA} B=${sessionFileB}`,
	);

	const page = await b.command({ type: "get_messages_page", limit: 10 });
	ok(
		page.success === true && typeof page.data?.totalMessages === "number",
		"get_messages_page returns the paginated shape",
		JSON.stringify(page),
	);

	const models = await b.command({ type: "get_available_models" });
	ok(models.success === true, "get_available_models succeeds", JSON.stringify(models).slice(0, 200));

	const ask = await b.command({ type: "set_ask_dialog", enabled: true });
	ok(ask.success === true, "set_ask_dialog (dialog) succeeds", JSON.stringify(ask));

	const abort = await b.command({ type: "abort" });
	ok(abort.success === true, "abort succeeds", JSON.stringify(abort));

	const codeB = await close(b);
	ok(codeB === 0, `phase B clean exit (code ${codeB})`);

	rmSync(root, { recursive: true, force: true });
	console.log(failures === 0 ? "VERDICT PASS" : `VERDICT FAIL (${failures})`);
	process.exit(failures === 0 ? 0 : 1);
}

main().catch(error => {
	console.error("smoke crashed:", error);
	rmSync(root, { recursive: true, force: true });
	process.exit(1);
});
