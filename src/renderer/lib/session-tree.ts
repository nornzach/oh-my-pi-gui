/**
 * Sidebar session forest. A session header records `parentSession` (a session
 * id or a session file path). Subagent transcripts also live in the artifact
 * directory beside the parent file; the session index points those at the
 * parent path. Either link nests the child under that session. A link that
 * does not name a session in this list, or that would cycle, leaves the
 * session at the root so it stays reachable. {@link listedSessions} decides
 * which files get a row and what they hang under.
 */

import type { SessionForkTrigger, SessionInfo } from "../../shared/ipc-types";

/** Forks created automatically by going back in a conversation (rewind, edit, retry). */
export function isAutomaticForkTrigger(trigger: SessionForkTrigger | undefined): boolean {
	return trigger === "rewind" || trigger === "edit" || trigger === "retry";
}

export interface SessionNode {
	session: SessionInfo;
	children: SessionNode[];
}

function pathKey(value: string): string {
	return value.replaceAll("\\", "/").replace(/\/+$/, "");
}

/** Looks up the session a header link names: a session file path, or a session id. */
function sessionLinks(sessions: readonly SessionInfo[]): (link: string | undefined) => SessionInfo | undefined {
	const byPath = new Map<string, SessionInfo>();
	const byId = new Map<string, SessionInfo>();
	for (const session of sessions) {
		byPath.set(pathKey(session.path), session);
		if (session.id && !byId.has(session.id)) byId.set(session.id, session);
	}
	return link => {
		const raw = link?.trim();
		return raw ? (byPath.get(pathKey(raw)) ?? byId.get(raw)) : undefined;
	};
}

/**
 * Each session's parent within `sessions`, keyed by session path. A link that
 * would close a cycle is dropped at the session the loop comes back to, which
 * becomes a root with the rest of the loop under it; a session that only
 * leads into the loop keeps its parent.
 */
export function sessionParents(sessions: readonly SessionInfo[]): Map<string, SessionInfo> {
	const linked = sessionLinks(sessions);
	const parentOf = new Map<string, SessionInfo>();
	for (const session of sessions) {
		const parent = linked(session.parentSessionPath) ?? linked(session.branchOf);
		if (parent && parent.path !== session.path) parentOf.set(session.path, parent);
	}
	for (const session of sessions) {
		const seen = new Set<string>([session.path]);
		let cursor = parentOf.get(session.path);
		while (cursor) {
			if (seen.has(cursor.path)) {
				parentOf.delete(cursor.path);
				break;
			}
			seen.add(cursor.path);
			cursor = parentOf.get(cursor.path);
		}
	}
	return parentOf;
}

/** Roots in input order; each parent's children in the order they were given. */
export function buildSessionTree(sessions: readonly SessionInfo[]): SessionNode[] {
	const parentOf = sessionParents(sessions);

	const childrenOf = new Map<string, SessionInfo[]>();
	const roots: SessionInfo[] = [];
	for (const session of sessions) {
		const parent = parentOf.get(session.path);
		if (!parent) {
			roots.push(session);
			continue;
		}
		const children = childrenOf.get(parent.path);
		if (children) children.push(session);
		else childrenOf.set(parent.path, [session]);
	}

	const nodeFor = (session: SessionInfo): SessionNode => ({
		session,
		children: (childrenOf.get(session.path) ?? []).map(nodeFor),
	});
	return roots.map(nodeFor);
}

/**
 * Lists of sessions to browse (the resume picker, recent projects) leave
 * subagent transcripts out: the sidebar shows them under their session.
 */
export function isSubagentSession(session: SessionInfo): boolean {
	return session.subagent === true;
}

/**
 * How long a session file may still change after its continuation began: its
 * writer closes in the background and flushes what it had queued.
 */
const CONTINUATION_SETTLE_MS = 2_000;

export interface ListedSessions {
	/** The rows, in input order, with each parent link naming the row to draw it under. */
	sessions: SessionInfo[];
	/** A session file left out → the listed session that carries its conversation on. */
	heirs: Map<string, string>;
}

/**
 * What a list of sessions shows, as opposed to what is on disk.
 *
 * When the agent finds its session file taken, it moves to a sibling file whose
 * header points back with `continuationOf`. That is one conversation in two
 * files, so the old file gets no row once nothing happened in it after the move.
 * It keeps one while `keep` says so (it is open in a tab) or if it kept changing
 * (another process stayed on it), and the continuation is then a child like a fork.
 *
 * Forks and branches of any generation sit directly under their family's root:
 * a chain of them is a list of alternatives, not a staircase. Subagent
 * transcripts stay under the session that ran them. A left-out file's move to
 * its heir, because the session index keeps the original of two copies.
 */
export function listedSessions(
	all: readonly SessionInfo[],
	keep: (session: SessionInfo) => boolean = () => false,
): ListedSessions {
	const linked = sessionLinks(all);
	const successors = new Map<string, SessionInfo>();
	for (const session of all) {
		const previous = linked(session.continuationOf);
		if (!previous || keep(previous)) continue;
		const began = Date.parse(session.created);
		// Strictly later, so a chain of continuations cannot loop.
		if (!(Date.parse(previous.created) < began)) continue;
		if (!(Date.parse(previous.modified) <= began + CONTINUATION_SETTLE_MS)) continue;
		const other = successors.get(previous.path);
		if (!other || Date.parse(session.modified) > Date.parse(other.modified)) successors.set(previous.path, session);
	}
	const heirOf = (session: SessionInfo): SessionInfo => {
		let heir = session;
		for (let next = successors.get(heir.path); next; next = successors.get(heir.path)) heir = next;
		return heir;
	};

	const parentOf = sessionParents(all);
	const familyRoot = (session: SessionInfo): SessionInfo => {
		let top = session;
		for (let next = parentOf.get(top.path); next; next = parentOf.get(top.path)) top = next;
		return heirOf(top);
	};
	// Walk only automatic rewind/edit/retry links so a rewind inside a deliberate
	// `/fork` promotes within its own fork lineage instead of hijacking the root.
	const autoFamilyRoot = (session: SessionInfo): SessionInfo => {
		let top = session;
		while (isAutomaticForkTrigger(top.forkTrigger)) {
			const next = parentOf.get(top.path);
			if (!next) break;
			top = next;
		}
		return heirOf(top);
	};

	// Within an automatic rewind/edit/retry lineage (excluding deliberate forks & subagents),
	// promote the most recently modified member to be the family's visible representative
	// head so the active continuation sits at the top and superseded turns fold underneath.
	const autoLineageMembers = new Map<string, SessionInfo[]>();
	const addToAutoLineage = (rootPath: string, member: SessionInfo) => {
		const bucket = autoLineageMembers.get(rootPath);
		if (bucket) bucket.push(member);
		else autoLineageMembers.set(rootPath, [member]);
	};
	for (const session of all) {
		if (heirOf(session) !== session || session.subagent) continue;
		if (!isAutomaticForkTrigger(session.forkTrigger)) continue;
		const root = autoFamilyRoot(session);
		if (root === session) continue;
		addToAutoLineage(root.path, session);
	}
	const promotedHeadForRoot = new Map<string, SessionInfo>();
	for (const [rootPath, autoMembers] of autoLineageMembers) {
		const rootSession = all.find(item => item.path === rootPath);
		const candidates =
			rootSession && heirOf(rootSession) === rootSession ? [rootSession, ...autoMembers] : autoMembers;
		let newest = candidates[0]!;
		for (const candidate of candidates) {
			if (Date.parse(candidate.modified) > Date.parse(newest.modified)) newest = candidate;
		}
		if (rootSession && newest.path !== rootSession.path) {
			promotedHeadForRoot.set(rootPath, newest);
		}
	}

	const heirs = new Map<string, string>();
	const sessions: SessionInfo[] = [];
	for (const session of all) {
		const heir = heirOf(session);
		if (heir !== session) {
			heirs.set(session.path, heir.path);
			continue;
		}
		const parent = parentOf.get(session.path);
		if (session.subagent && parent) {
			sessions.push({ ...session, parentSessionPath: heirOf(parent).path, branchOf: undefined });
			continue;
		}
		const autoRoot = autoFamilyRoot(session);
		const promotedHead = promotedHeadForRoot.get(autoRoot.path);
		if (promotedHead) {
			const autoRootDeliberateTrigger =
				autoRoot.forkTrigger && !isAutomaticForkTrigger(autoRoot.forkTrigger) ? autoRoot.forkTrigger : undefined;
			if (session.path === promotedHead.path) {
				const autoRootParent = parentOf.get(autoRoot.path);
				const inheritedRoot = autoRootParent ? familyRoot(autoRootParent) : undefined;
				const shownParent = inheritedRoot
					? (promotedHeadForRoot.get(inheritedRoot.path) ?? inheritedRoot)
					: undefined;
				sessions.push({
					...session,
					...(autoRootDeliberateTrigger ? { forkTrigger: autoRootDeliberateTrigger } : {}),
					parentSessionPath: shownParent && shownParent.path !== session.path ? shownParent.path : undefined,
					branchOf: undefined,
				});
				continue;
			}
			sessions.push({
				...session,
				...(session.path === autoRoot.path && autoRootDeliberateTrigger
					? { forkTrigger: promotedHead.forkTrigger }
					: {}),
				parentSessionPath: promotedHead.path,
				branchOf: undefined,
			});
			continue;
		}
		if (!parent) {
			sessions.push(session);
			continue;
		}
		const root = familyRoot(session);
		const shownParent = promotedHeadForRoot.get(root.path) ?? root;
		sessions.push({
			...session,
			parentSessionPath: shownParent === session ? undefined : shownParent.path,
			branchOf: undefined,
		});
	}
	return { sessions, heirs };
}

export interface FoldedSessionFamilies {
	/** Top-level visible sessions in input order (superseded rewind/edit/retry siblings folded). */
	roots: SessionInfo[];
	/** Map from visible representative head path → its folded family siblings (newest first). */
	foldedByHead: Map<string, SessionInfo[]>;
}

/**
 * Collapse automatic rewind/edit/retry families for flat session lists (e.g. the
 * `/resume` picker). Manual `/fork` branches and sessions matching `keep` stay
 * visible at top level so deliberate branches are never hidden.
 */
export function foldAutomaticForkFamilies(
	sessions: readonly SessionInfo[],
	keep: (session: SessionInfo) => boolean = () => false,
): FoldedSessionFamilies {
	const byPath = new Map(sessions.map(session => [session.path, session]));
	const foldedByHead = new Map<string, SessionInfo[]>();
	const foldedPaths = new Set<string>();

	// Identify heads that have automatic-fork relatives pointing to them via parentSessionPath.
	const headHasAutoChild = new Set<string>();
	for (const session of sessions) {
		if (!session.parentSessionPath) continue;
		const head = byPath.get(session.parentSessionPath);
		if (!head || head.path === session.path) continue;
		if (isAutomaticForkTrigger(session.forkTrigger) || isAutomaticForkTrigger(head.forkTrigger)) {
			headHasAutoChild.add(head.path);
		}
	}

	for (const session of sessions) {
		if (!session.parentSessionPath) continue;
		const head = byPath.get(session.parentSessionPath);
		if (!head || head.path === session.path) continue;
		if (!headHasAutoChild.has(head.path)) continue;
		// Keep deliberate forks (`/fork`, `/btw`, `/tan`, etc.) and explicitly kept sessions visible.
		if (session.forkTrigger && !isAutomaticForkTrigger(session.forkTrigger)) continue;
		if (keep(session)) continue;
		const list = foldedByHead.get(head.path);
		if (list) list.push(session);
		else foldedByHead.set(head.path, [session]);
		foldedPaths.add(session.path);
	}

	const roots = sessions.filter(session => !foldedPaths.has(session.path));
	return { roots, foldedByHead };
}

/** The sessions a person would pick from: listed, without subagent transcripts. */
export function browsableSessions(all: readonly SessionInfo[]): SessionInfo[] {
	return listedSessions(all).sessions.filter(session => !isSubagentSession(session));
}

export interface SessionRank {
	pinned: (session: SessionInfo) => boolean;
	recency: (session: SessionInfo) => number;
}

/**
 * Roots only: a family is pinned when any member is, and sorts by its newest
 * member, so a subagent that just ran keeps its parent with it at the top.
 * Children keep the order {@link buildSessionTree} recorded.
 */
export function orderSessionForest(nodes: readonly SessionNode[], rank: SessionRank): SessionNode[] {
	const pinned = (node: SessionNode): boolean => rank.pinned(node.session) || node.children.some(pinned);
	const recency = (node: SessionNode): number =>
		node.children.reduce((max, child) => Math.max(max, recency(child)), rank.recency(node.session));
	return [...nodes].sort((a, b) => {
		const pinDelta = (pinned(a) ? 0 : 1) - (pinned(b) ? 0 : 1);
		if (pinDelta !== 0) return pinDelta;
		return recency(b) - recency(a);
	});
}
