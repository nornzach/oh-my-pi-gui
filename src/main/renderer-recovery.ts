import type { RenderProcessGoneDetails } from "electron";
import { WINDOWS_SHUTDOWN_EXIT_CODE } from "./gpu-fallback";

export const RENDERER_RECOVERY_COOLDOWN_MS = 30_000;

/**
 * True when a renderer exit indicates a genuine crash rather than normal
 * shutdown/OS termination (`clean-exit`, `killed`, or Windows `DBG_TERMINATE_PROCESS`).
 */
export function isRendererProcessCrash(details: {
	reason: RenderProcessGoneDetails["reason"];
	exitCode?: number | null;
}): boolean {
	if (details.reason === "clean-exit" || details.reason === "killed") return false;
	if (details.exitCode === WINDOWS_SHUTDOWN_EXIT_CODE) return false;
	return true;
}

export interface ApplicationResourceIdentity {
	device: number;
	inode: number;
	size: number;
	modifiedAt: number;
}

/**
 * A packaged app must never reload renderer files through an archive that was
 * replaced after launch. Electron can otherwise combine the old ASAR index
 * with bytes from the new archive and serve an asset chunk as index.html.
 */
export function applicationResourcesChanged(
	launchIdentity: ApplicationResourceIdentity | null,
	currentIdentity: ApplicationResourceIdentity | null,
): boolean {
	if (launchIdentity === null) return false;
	if (currentIdentity === null) return true;
	return (
		launchIdentity.device !== currentIdentity.device ||
		launchIdentity.inode !== currentIdentity.inode ||
		launchIdentity.size !== currentIdentity.size ||
		launchIdentity.modifiedAt !== currentIdentity.modifiedAt
	);
}

/** Reload real crashes, but never turn a boot crash into a tight reload loop. */
export function shouldReloadRenderer(
	reason: RenderProcessGoneDetails["reason"],
	lastRecoveryAt: number,
	now: number,
	exitCode?: number | null,
): boolean {
	return isRendererProcessCrash({ reason, exitCode }) && now - lastRecoveryAt >= RENDERER_RECOVERY_COOLDOWN_MS;
}

/**
 * Which renderer failures justify replacing the whole process when the packaged
 * resources were swapped underneath it. A console error or an in-place main-frame
 * navigation is routine — both used to relaunch the app and kill every running
 * agent; only a load failure or a dead process means the shell is unrecoverable.
 */
export type RendererFailure =
	| { kind: "console-error" }
	| { kind: "main-frame-navigation" }
	| { kind: "load-failure"; mainFrame: boolean }
	| { kind: "process-gone"; reloadable: boolean };

export function shouldRestartForChangedResources(failure: RendererFailure): boolean {
	switch (failure.kind) {
		case "load-failure":
			return failure.mainFrame;
		case "process-gone":
			return failure.reloadable;
		default:
			return false;
	}
}
