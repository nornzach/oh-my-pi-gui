import { useTabRpc } from "../../lib/tab-rpc";
import { useRuntimeTabId, withSessionRuntime } from "../../stores/session-runtime-context";
/**
 * Lazily loaded subagent transcript (byte pagination), shared by the list
 * rows and the DAG detail pane. Loaded pages also feed the graph's tool-call
 * ownership registry so nested spawn edges resolve progressively.
 */

import { RefreshCw } from "lucide-react";
import { memo, useCallback, useEffect, useRef, useState } from "react";
import type { AgentMessage, SubagentSnapshot } from "../../../shared/rpc-types";
import { describeError } from "../../lib/errors";
import { useT } from "../../lib/i18n";
import { messageText } from "../../lib/messages";
import { toast } from "../../stores/toast";
import { Button, Spinner } from "../common";
import { isLiveSubagentStatus, registerTranscriptToolCalls } from "./subagent-graph";

const SUBAGENT_TRANSCRIPT_MAX_BYTES = 512 * 1024;
const SUBAGENT_TRANSCRIPT_MAX_CHUNKS_PER_LOAD = 16;
const SUBAGENT_TRANSCRIPT_MAX_EMPTY_CHUNKS = 64;
const INITIAL_VISIBLE_MESSAGES = 80;
const LOAD_EARLIER_STEP = 80;

interface TranscriptState {
	loading: boolean;
	messages: AgentMessage[];
	nextByte: number;
	hasMore: boolean;
}

export const SubagentTranscript = memo(
	function SubagentTranscript({ agent }: { agent: SubagentSnapshot }) {
		const t = useT();
		const rpc = useTabRpc();
		const tabId = useRuntimeTabId();
		const generation = useRef(0);
		const [error, setError] = useState<string | null>(null);
		const [visibleCount, setVisibleCount] = useState(INITIAL_VISIBLE_MESSAGES);
		const [state, setState] = useState<TranscriptState>({
			loading: true,
			messages: [],
			nextByte: 0,
			hasMore: true,
		});
		const loadingRef = useRef(false);
		// `agent.status` changes arrive via prop updates after `load` has memoized —
		// track it in a ref so a running agent keeps a refresh affordance without
		// recreating `load` (which would re-run load(0) and duplicate messages).
		const statusRef = useRef(agent.status);
		useEffect(() => {
			statusRef.current = agent.status;
		}, [agent.status]);

		const load = useCallback(
			async (fromByte: number) => {
				if (loadingRef.current) return;
				loadingRef.current = true;
				const version = generation.current;
				setError(null);
				setState(prev => ({ ...prev, loading: true }));
				let byteOffset = fromByte;
				let resetApplied = fromByte === 0;
				let collected: AgentMessage[] = [];
				let lastServerHasMore = false;
				let chunksLoaded = 0;
				try {
					for (;;) {
						const response = await rpc.getSubagentMessages(agent.id, agent.sessionFile, byteOffset, {
							includeEntries: false,
							maxBytes: SUBAGENT_TRANSCRIPT_MAX_BYTES,
						});
						if (version !== generation.current) return;
						if (!response.success) {
							setError(describeError(response.error));
							toast({ variant: "error", title: t("subagent.transcriptFailed"), message: response.error });
							setState(prev =>
								collected.length > 0
									? {
											loading: false,
											messages: resetApplied ? collected : [...prev.messages, ...collected],
											nextByte: byteOffset,
											hasMore: true,
										}
									: { ...prev, loading: false, hasMore: false },
							);
							return;
						}
						const data = (response.data ?? {}) as {
							messages?: AgentMessage[];
							nextByte?: number;
							reset?: boolean;
							hasMore?: boolean;
						};
						const incoming = Array.isArray(data.messages) ? data.messages : [];
						if (data.reset) {
							resetApplied = true;
							collected = [];
						}
						if (incoming.length > 0) {
							collected.push(...incoming);
							if (tabId) withSessionRuntime(tabId, () => registerTranscriptToolCalls(agent.id, incoming));
							else registerTranscriptToolCalls(agent.id, incoming);
						}
						const prevOffset = data.reset ? 0 : byteOffset;
						const nextByte = typeof data.nextByte === "number" ? data.nextByte : byteOffset;
						const advanced = nextByte > prevOffset;
						byteOffset = nextByte;
						lastServerHasMore = data.hasMore ?? incoming.length > 0;
						chunksLoaded += 1;

						if (data.hasMore !== true || !advanced) break;
						if (collected.length > 0 && chunksLoaded >= SUBAGENT_TRANSCRIPT_MAX_CHUNKS_PER_LOAD) break;
						if (chunksLoaded >= SUBAGENT_TRANSCRIPT_MAX_EMPTY_CHUNKS) break;
					}
					if (version !== generation.current) return;
					setState(prev => ({
						loading: false,
						messages: resetApplied ? collected : [...prev.messages, ...collected],
						nextByte: byteOffset,
						// A still-running agent keeps its load-more affordance even when
						// caught up (0 new messages) — it doubles as the refresh button.
						hasMore: lastServerHasMore || isLiveSubagentStatus(statusRef.current),
					}));
				} catch (cause) {
					if (version === generation.current) {
						setError(describeError(cause));
						setState(previous =>
							collected.length > 0
								? {
										loading: false,
										messages: resetApplied ? collected : [...previous.messages, ...collected],
										nextByte: byteOffset,
										hasMore: true,
									}
								: { ...previous, loading: false },
						);
					}
				} finally {
					if (version === generation.current) loadingRef.current = false;
				}
			},
			[agent.id, agent.sessionFile, t, rpc.getSubagentMessages, tabId],
		);

		useEffect(() => {
			generation.current++;
			loadingRef.current = false;
			setVisibleCount(INITIAL_VISIBLE_MESSAGES);
			setState({ loading: true, messages: [], nextByte: 0, hasMore: true });
			void load(0);
			return () => {
				generation.current++;
			};
		}, [load]);

		if (state.loading && state.messages.length === 0) {
			return (
				<div className="flex items-center gap-2 px-2 py-3">
					<Spinner size="sm" />
					<span className="text-omp-sm text-(--omp-dim)">{t("subagent.loadingTranscript")}</span>
				</div>
			);
		}

		const startIndex = Math.max(0, state.messages.length - visibleCount);
		const visibleMessages = startIndex > 0 ? state.messages.slice(startIndex) : state.messages;

		return (
			<div className="space-y-1.5 px-2 py-2">
				{error &&
					(state.messages.length === 0 ? (
						<div className="flex flex-col items-start gap-2">
							<p role="alert" className="text-omp-sm text-(--omp-error)">
								{error}
							</p>
							<Button icon={<RefreshCw size={12} />} onClick={() => void load(0)} size="sm" variant="secondary">
								{t("common.retry")}
							</Button>
						</div>
					) : (
						/* Rows from the last good page stay on screen under the failure. */
						<p role="alert" className="text-omp-sm text-(--omp-error)">
							{error}
						</p>
					))}
				{!error && state.messages.length === 0 && (
					<div className="text-omp-sm text-(--omp-dim) italic">{t("subagent.noEntries")}</div>
				)}
				{startIndex > 0 && (
					<button
						className="text-omp-sm text-(--omp-link) transition-colors hover:brightness-125"
						onClick={() => setVisibleCount(count => count + LOAD_EARLIER_STEP)}
						type="button"
					>
						{t("subagent.loadEarlier", { count: startIndex })}
					</button>
				)}
				{visibleMessages.map((message, index) => {
					const text = messageText(message);
					if (!text) return null;
					return (
						<div className="rounded-sm border-l-2 border-(--omp-border-muted) px-2 py-1" key={startIndex + index}>
							<div className="mb-0.5 text-omp-xxs font-semibold text-(--omp-dim)">{message.role}</div>
							<div className="text-omp-sm leading-snug break-words whitespace-pre-wrap text-(--omp-muted)">
								{text.length > 1200 ? `${text.slice(0, 1200)}…` : text}
							</div>
						</div>
					);
				})}
				{state.hasMore && (
					<button
						className="flex items-center gap-1.5 text-omp-sm text-(--omp-link) transition-colors hover:brightness-125 disabled:opacity-50"
						disabled={state.loading}
						onClick={() => void load(state.nextByte)}
						type="button"
					>
						{state.loading ? <Spinner size="sm" /> : <RefreshCw size={10} />}
						{t("subagent.loadMore")}
					</button>
				)}
			</div>
		);
	},
	(prev, next) =>
		prev.agent.id === next.agent.id &&
		prev.agent.sessionFile === next.agent.sessionFile &&
		prev.agent.status === next.agent.status &&
		(!isLiveSubagentStatus(next.agent.status) ||
			(prev.agent.progress?.requests === next.agent.progress?.requests &&
				prev.agent.progress?.toolCount === next.agent.progress?.toolCount)),
);
