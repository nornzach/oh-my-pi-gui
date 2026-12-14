/**
 * The agent's tool-approval prompt as it arrives over RPC: a plain `select`
 * whose title reads "Allow tool: <name>\n<details>" and whose options end in
 * "Deny". Shared by the approval dialog and by scheduled runs, which answer
 * every such prompt with "Deny" except for the GUI's own host tools: omp
 * gives every host tool the exec tier, so those prompt in any mode below yolo.
 */

import type { ExtensionUIRequest } from "./rpc-types";

export const APPROVAL_TITLE_PREFIX = "Allow tool: ";
export const APPROVAL_APPROVE = "Approve";
export const APPROVAL_APPROVE_ONCE = "Approve Once";
export const APPROVAL_DENY = "Deny";

export type ApprovalSelect = Extract<ExtensionUIRequest, { method: "select" }>;
export type ApprovalConfirm = Extract<ExtensionUIRequest, { method: "confirm" }>;

export function isApprovalRequest(request: ExtensionUIRequest): request is ApprovalSelect {
	if (request.method !== "select") return false;
	if (request.approval === true) return true;
	if (!request.title.startsWith(APPROVAL_TITLE_PREFIX)) return false;
	const { options } = request;
	// Grants shift "Approve" to "Approve Once" alongside scope grants; either label plus a "Deny" tail is an approval.
	return (
		(options.includes(APPROVAL_APPROVE) || options.includes(APPROVAL_APPROVE_ONCE)) &&
		options.at(-1) === APPROVAL_DENY
	);
}

/** Foreground computer takeover confirmation prompt issued by the computer-use supervisor. */
export function isComputerTakeoverConfirm(request: ExtensionUIRequest): request is ApprovalConfirm {
	if (request.method !== "confirm") return false;
	const title = request.title.toLowerCase();
	return (
		title.includes("foreground computer control") ||
		(title.includes("computer") && (title.includes("control") || title.includes("takeover")))
	);
}

/** Pick an exact choice label present in `options` so omp accepts the approval answer even when grants are offered. */
export function resolveApprovalChoice(options: readonly string[], approved: boolean, preferredChoice?: string): string {
	if (!approved) return options.includes(APPROVAL_DENY) ? APPROVAL_DENY : (options.at(-1) ?? APPROVAL_DENY);
	if (preferredChoice && options.includes(preferredChoice) && preferredChoice !== APPROVAL_DENY) {
		return preferredChoice;
	}
	if (options.includes(APPROVAL_APPROVE)) return APPROVAL_APPROVE;
	if (options.includes(APPROVAL_APPROVE_ONCE)) return APPROVAL_APPROVE_ONCE;
	return options.find(opt => opt !== APPROVAL_DENY) ?? APPROVAL_APPROVE;
}

/** Split approval select options into distinct approve choices (preserving exact labels) and the deny label. */
export function partitionApprovalOptions(
	options: readonly string[],
	fallbackAllow: string,
	fallbackDeny: string,
): { allowOptions: string[]; denyLabel: string; hasExplicitOptions: boolean } {
	const cleaned = options.map(opt => opt.trim()).filter(Boolean);
	if (cleaned.length === 0) {
		return { allowOptions: [fallbackAllow], denyLabel: fallbackDeny, hasExplicitOptions: false };
	}
	const denyOpt = cleaned.find(opt => /^deny$/i.test(opt));
	const allowOptions = cleaned.filter(opt => !/^deny$/i.test(opt));
	return {
		allowOptions: allowOptions.length > 0 ? allowOptions : [fallbackAllow],
		denyLabel: denyOpt ?? fallbackDeny,
		hasExplicitOptions: allowOptions.length > 0,
	};
}

/** Tool name (empty when the title has none) and the detail lines under it. */
/** The tool an approval prompt asks about; null for any other request. */
export function approvalToolName(request: ExtensionUIRequest): string | null {
	return isApprovalRequest(request) ? parseApprovalTitle(request.title).toolName : null;
}

export function parseApprovalTitle(title: string): { toolName: string; body: string } {
	const lines = title.split("\n");
	const first = lines[0] ?? "";
	const toolName = first.startsWith(APPROVAL_TITLE_PREFIX) ? first.slice(APPROVAL_TITLE_PREFIX.length).trim() : first;
	return { toolName, body: lines.slice(1).join("\n").trim() };
}
