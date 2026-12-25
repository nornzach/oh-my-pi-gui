/**
 * Inline `bash.patterns` rule creator rendered inside `ApprovalDialog` for
 * `bash` tool calls (#125). Supports single commands (allowlist-based pattern
 * suggestions + Always allow / Always deny) and compound commands (per-segment
 * Core-authoritative status, editable globs, per-segment Allow / Deny toggles,
 * and optional enablement of `bash.allowCompoundCommands` for `&&` chains).
 *
 * Layering safety: always reads `provenance["bash.patterns"].globalValue` as
 * the writable global base so untrusted project/overlay rules are never copied
 * into operator global config, and warns if a higher layer outranks the save.
 */

import { Ban, Check, ShieldAlert, ShieldCheck } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { SettingProvenance } from "../../../shared/rpc-types";
import {
	type BashPatternApproval,
	type BashPatternRule,
	type BashPatternSuggestion,
	findMatchingBashRule,
	hasUnsafeAllowShellSyntax,
	isStatefulOrWrapperCommand,
	isTruncatedPromptCommand,
	isWildcardOnlyPattern,
	normalizeBashPattern,
	type ParsedBashApproval,
	type ParsedBashSegment,
	resolveBashPatternLayers,
	suggestBashPatterns,
	upsertBashPatternRules,
} from "../../lib/bash-patterns";
import { cx } from "../../lib/format";
import { useT } from "../../lib/i18n";
import type { TabRpc } from "../../lib/tab-rpc";
import { toast } from "../../stores/toast";
import { Badge, Button } from "../common";

type SegmentDecision = "none" | "allow" | "deny";

interface SegmentDraft {
	pattern: string;
	decision: SegmentDecision;
	suggestions: BashPatternSuggestion[];
}

export interface BashApprovalRulesProps {
	parsed: ParsedBashApproval;
	rpc: Pick<TabRpc, "getSettings" | "setSetting">;
	saving: boolean;
	canApprove?: boolean;
	onSavingChange: (saving: boolean) => void;
	onDecision: (approved: boolean) => void;
}

const INPUT_CLASS =
	"w-full min-w-0 rounded-md border border-(--omp-input-border) bg-(--omp-input-bg) px-2 py-1 font-mono text-omp-xs text-(--omp-text) outline-none transition-colors focus:border-(--omp-input-focus-border) disabled:opacity-50";

function buildSegmentDrafts(segments: readonly ParsedBashSegment[]): SegmentDraft[] {
	return segments.map(segment => {
		const suggestions = suggestBashPatterns(segment.command);
		return {
			pattern:
				suggestions[0]?.pattern ??
				(isTruncatedPromptCommand(segment.command) ? "" : normalizeBashPattern(segment.command)),
			decision: "none",
			suggestions,
		};
	});
}

function segmentMatchState(
	segment: ParsedBashSegment,
	effectiveRules: readonly BashPatternRule[],
	allowedEnvVars: readonly string[],
): { kind: "allowed" | "prompt" | "critical" | "blocked" | "unmatched"; detail?: string } {
	// Trust Core's authoritative per-segment verdict first so rejected segments are never painted green.
	if (segment.coreStatus === "allowed") return { kind: "allowed", detail: segment.coreReason };
	if (segment.coreStatus === "critical") return { kind: "critical", detail: segment.coreReason };
	if (segment.coreStatus === "blocked") return { kind: "blocked", detail: segment.coreReason };
	if (segment.coreStatus === "prompt") return { kind: "prompt", detail: segment.coreReason };

	const matched = findMatchingBashRule(segment.command, effectiveRules, allowedEnvVars);
	if (matched) {
		if (matched.approval === "allow") return { kind: "allowed", detail: matched.match };
		if (matched.approval === "deny") return { kind: "blocked", detail: matched.match };
		return { kind: "prompt", detail: matched.match };
	}
	return { kind: "unmatched" };
}

function extractLayerResponse(data: unknown): {
	effectiveValue: unknown;
	provenance?: SettingProvenance;
	allowCompoundCommands?: boolean;
	allowedEnvVars?: string[];
} {
	const record = data as
		| { values?: Record<string, unknown>; provenance?: Record<string, SettingProvenance> }
		| undefined;
	const values = record?.values;
	const provenance = record?.provenance?.["bash.patterns"];
	return {
		effectiveValue: values?.["bash.patterns"],
		provenance,
		allowCompoundCommands:
			typeof values?.["bash.allowCompoundCommands"] === "boolean" ? values["bash.allowCompoundCommands"] : undefined,
		allowedEnvVars: Array.isArray(values?.["bash.allowedEnvVars"])
			? values["bash.allowedEnvVars"].filter((entry): entry is string => typeof entry === "string")
			: undefined,
	};
}

export function BashApprovalRules({
	parsed,
	rpc,
	saving,
	canApprove = true,
	onSavingChange,
	onDecision,
}: BashApprovalRulesProps) {
	const t = useT();
	const mountedRef = useRef(true);
	const savingRef = useRef(false);
	const onSavingChangeRef = useRef(onSavingChange);
	onSavingChangeRef.current = onSavingChange;
	const [effectiveRules, setEffectiveRules] = useState<BashPatternRule[]>([]);
	const [globalRules, setGlobalRules] = useState<BashPatternRule[]>([]);
	const [allowedEnvVars, setAllowedEnvVars] = useState<string[]>([]);
	const [allowCompoundCommands, setAllowCompoundCommands] = useState<boolean | null>(null);
	const [enableCompound, setEnableCompound] = useState(true);

	const singleSegment = !parsed.isCompound ? parsed.segments[0] : undefined;
	const singleSuggestions = useMemo(
		() => (singleSegment ? suggestBashPatterns(singleSegment.command) : []),
		[singleSegment],
	);
	const [singlePattern, setSinglePattern] = useState(
		() =>
			singleSuggestions[0]?.pattern ??
			(singleSegment && !isTruncatedPromptCommand(singleSegment.command)
				? normalizeBashPattern(singleSegment.command)
				: ""),
	);
	const [segmentDrafts, setSegmentDrafts] = useState<SegmentDraft[]>(() => buildSegmentDrafts(parsed.segments));

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
			if (savingRef.current) {
				savingRef.current = false;
				onSavingChangeRef.current(false);
			}
		};
	}, []);

	useEffect(() => {
		setSinglePattern(
			singleSuggestions[0]?.pattern ??
				(singleSegment && !isTruncatedPromptCommand(singleSegment.command)
					? normalizeBashPattern(singleSegment.command)
					: ""),
		);
	}, [singleSegment, singleSuggestions]);

	useEffect(() => {
		setSegmentDrafts(buildSegmentDrafts(parsed.segments));
	}, [parsed.segments]);

	useEffect(() => {
		let cancelled = false;
		if (typeof rpc.getSettings !== "function") return;
		try {
			const pending = rpc.getSettings(["bash.patterns", "bash.allowCompoundCommands", "bash.allowedEnvVars"]);
			if (!pending || typeof pending.then !== "function") return;
			void pending
				.then(res => {
					if (cancelled || !mountedRef.current || !res.success) return;
					const extracted = extractLayerResponse(res.data);
					const layers = resolveBashPatternLayers(extracted.effectiveValue, extracted.provenance);
					const nextEnv = extracted.allowedEnvVars ?? [];
					setEffectiveRules(layers.effectiveRules);
					setGlobalRules(layers.globalRules);
					if (extracted.allowCompoundCommands !== undefined) {
						setAllowCompoundCommands(extracted.allowCompoundCommands);
					}
					if (extracted.allowedEnvVars !== undefined) {
						setAllowedEnvVars(nextEnv);
					}
					// Clear any pre-load "allow" selection on segments that turn out to already be allowed/blocked.
					if (parsed.isCompound) {
						setSegmentDrafts(prev =>
							prev.map((item, idx) => {
								const seg = parsed.segments[idx];
								if (!seg || item.decision !== "allow") return item;
								const state = segmentMatchState(seg, layers.effectiveRules, nextEnv);
								return state.kind === "allowed" || state.kind === "blocked" || state.kind === "critical"
									? { ...item, decision: "none" }
									: item;
							}),
						);
					}
				})
				.catch(() => {});
		} catch {
			// Preload/RPC may be unavailable in isolated test harnesses or startup races.
		}
		return () => {
			cancelled = true;
		};
	}, [rpc, parsed.isCompound, parsed.segments]);

	const saveRulesAndDecide = async (
		additions: BashPatternRule[],
		approved: boolean,
		shouldEnableCompound: boolean,
		commandsToCheck: readonly string[],
	) => {
		const validAdditions = additions
			.map(rule => ({ ...rule, match: normalizeBashPattern(rule.match) }))
			.filter(
				rule =>
					rule.match.length > 0 &&
					!(
						rule.approval === "allow" &&
						(isWildcardOnlyPattern(rule.match) || hasUnsafeAllowShellSyntax(rule.match))
					),
			);
		if (validAdditions.length === 0 || saving || savingRef.current) return;

		savingRef.current = true;
		onSavingChange(true);
		try {
			// Re-read current global rules before writing so concurrent edits are preserved
			// and higher-layer (project/overlay/runtime) rules are never promoted into global config.
			let writableGlobalRules = globalRules;
			if (typeof rpc.getSettings === "function") {
				try {
					const latest = await rpc.getSettings(["bash.patterns"]);
					if (!mountedRef.current) return;
					if (latest.success) {
						const extracted = extractLayerResponse(latest.data);
						const layers = resolveBashPatternLayers(extracted.effectiveValue, extracted.provenance);
						writableGlobalRules = layers.globalRules;
					}
				} catch {
					// Fall back to the initially loaded global rules when refresh fails.
				}
			}

			if (!mountedRef.current) return;
			const nextRules = upsertBashPatternRules(writableGlobalRules, validAdditions);
			const saveRes = await rpc.setSetting("bash.patterns", nextRules);
			if (!mountedRef.current) return;
			if (!saveRes.success) {
				toast({ variant: "error", title: t("settings.saveFailed"), message: saveRes.error });
				savingRef.current = false;
				onSavingChange(false);
				return;
			}

			if (shouldEnableCompound) {
				const compoundRes = await rpc.setSetting("bash.allowCompoundCommands", true);
				if (!mountedRef.current) return;
				if (!compoundRes.success) {
					toast({ variant: "warning", title: t("settings.saveFailed"), message: compoundRes.error });
				}
			}

			// Detect when a higher config layer replaces or outranks the newly written global rules.
			const saveData = saveRes.data as { value?: unknown; provenance?: SettingProvenance } | undefined;
			const afterLayers = resolveBashPatternLayers(saveData?.value, saveData?.provenance);
			const overriddenByHigherLayer =
				afterLayers.higherLayer !== undefined &&
				(afterLayers.globalReplaced ||
					validAdditions.some((added, idx) => {
						const cmd = commandsToCheck[idx];
						if (!cmd) return !afterLayers.effectiveRules.some(r => r.match === added.match);
						const effectiveMatch = findMatchingBashRule(cmd, afterLayers.effectiveRules, allowedEnvVars);
						return effectiveMatch !== undefined && effectiveMatch.approval !== added.approval;
					}));

			if (overriddenByHigherLayer && afterLayers.higherLayer) {
				toast({
					variant: "warning",
					message: t("approval.bash.savedOverridden", { layer: afterLayers.higherLayer }),
				});
			} else {
				toast({
					variant: "success",
					message:
						validAdditions.length === 1
							? t(
									validAdditions[0]?.approval === "deny"
										? "approval.bash.savedDenyOne"
										: "approval.bash.savedAllowOne",
									{ pattern: validAdditions[0]?.match ?? "" },
								)
							: t("approval.bash.savedMany", { count: validAdditions.length }),
				});
			}
			savingRef.current = false;
			onSavingChange(false);
			onDecision(approved);
		} catch (cause) {
			if (!mountedRef.current) return;
			toast({ variant: "error", title: t("settings.saveFailed"), message: String(cause) });
			savingRef.current = false;
			onSavingChange(false);
		}
	};

	if (parsed.segments.length === 0) return null;

	// ── Single command rule section ────────────────────────────────────────────
	if (!parsed.isCompound && singleSegment) {
		const normalizedDraft = normalizeBashPattern(singlePattern);
		const matchedRule = findMatchingBashRule(singleSegment.command, effectiveRules, allowedEnvVars);
		const wildcardOnly = isWildcardOnlyPattern(normalizedDraft);
		const unsafeAllow = normalizedDraft.length > 0 && hasUnsafeAllowShellSyntax(normalizedDraft);
		const allowBlockedMessage = parsed.isCritical
			? t("approval.bash.criticalAllowBlocked")
			: parsed.isRestrictedFolder
				? t("approval.bash.restrictedAllowBlocked")
				: wildcardOnly
					? t("approval.bash.wildcardOnlyHint")
					: unsafeAllow
						? t("approval.bash.shellSyntaxHint")
						: parsed.truncated && normalizedDraft.length === 0
							? t("approval.bash.truncatedHint")
							: null;
		const allowDisabled =
			saving ||
			!canApprove ||
			normalizedDraft.length === 0 ||
			parsed.isCritical ||
			parsed.isRestrictedFolder ||
			wildcardOnly ||
			unsafeAllow;

		return (
			<div className="mt-3 rounded-lg border border-(--omp-border-muted) p-3">
				<div className="flex flex-wrap items-center justify-between gap-2">
					<span className="text-omp-xs font-medium text-(--omp-text-secondary)">
						{t("approval.bash.saveRuleTitle")}
					</span>
					{matchedRule && (
						<span className="font-mono text-omp-xxs text-(--omp-dim)">
							{t("approval.bash.matchedRule", {
								pattern: matchedRule.match,
								action: t(`settings.editors.approval.${matchedRule.approval}`),
							})}
						</span>
					)}
				</div>

				{singleSuggestions.length > 1 && (
					<div className="mt-2 flex flex-wrap gap-1.5">
						{singleSuggestions.map(suggestion => {
							const active = normalizedDraft === suggestion.pattern;
							return (
								<button
									className={cx(
										"max-w-full truncate rounded-md border px-2 py-0.5 font-mono text-omp-xxs transition-colors",
										active
											? "border-(--omp-border-accent) bg-(--omp-selected-bg) text-(--omp-text)"
											: "border-(--omp-border-muted) text-(--omp-muted) hover:border-(--omp-border-accent) hover:text-(--omp-text)",
									)}
									disabled={saving}
									key={suggestion.pattern}
									onClick={() => setSinglePattern(suggestion.pattern)}
									title={suggestion.pattern}
									type="button"
								>
									{suggestion.pattern}
								</button>
							);
						})}
					</div>
				)}

				<div className="mt-2 flex flex-col gap-2 sm:flex-row sm:items-center">
					<input
						aria-label={t("approval.bash.patternInputLabel")}
						className={INPUT_CLASS}
						disabled={saving}
						onChange={event => setSinglePattern(event.target.value)}
						placeholder={t("settings.editors.bashPatterns.patternPlaceholder")}
						spellCheck={false}
						value={singlePattern}
					/>
					<div className="flex shrink-0 items-center gap-1.5">
						{canApprove && (
							<Button
								disabled={allowDisabled}
								icon={<ShieldCheck size={12} />}
								onClick={() =>
									void saveRulesAndDecide([{ match: normalizedDraft, approval: "allow" }], true, false, [
										singleSegment.command,
									])
								}
								size="sm"
								variant="secondary"
							>
								{t("approval.bash.alwaysAllow")}
							</Button>
						)}
						<Button
							disabled={saving || normalizedDraft.length === 0}
							icon={<Ban size={12} />}
							onClick={() =>
								void saveRulesAndDecide([{ match: normalizedDraft, approval: "deny" }], false, false, [
									singleSegment.command,
								])
							}
							size="sm"
							variant="danger"
						>
							{t("approval.bash.alwaysDeny")}
						</Button>
					</div>
				</div>

				{allowBlockedMessage && (
					<p className="mt-1.5 text-omp-xxs leading-snug text-(--omp-dim)">{allowBlockedMessage}</p>
				)}
			</div>
		);
	}

	// ── Compound command breakdown & per-segment rules ────────────────────────
	const states = parsed.segments.map(segment => segmentMatchState(segment, effectiveRules, allowedEnvVars));

	const segmentAllowEligible = (index: number, pattern: string): boolean => {
		const segment = parsed.segments[index];
		const state = states[index];
		if (!segment || !state || !canApprove) return false;
		if (parsed.isRestrictedFolder || state.kind === "critical") return false;
		const normalized = normalizeBashPattern(pattern);
		if (normalized.length === 0) return false;
		if (isWildcardOnlyPattern(normalized) || hasUnsafeAllowShellSyntax(normalized)) return false;
		return true;
	};

	const selectedEntries = segmentDrafts
		.map((draft, index) => ({ draft, index }))
		.filter(({ draft, index }) => {
			if (draft.decision === "none") return false;
			const normalized = normalizeBashPattern(draft.pattern);
			if (normalized.length === 0) return false;
			if (draft.decision === "allow" && !segmentAllowEligible(index, normalized)) return false;
			return true;
		});
	const hasAllowSelection = selectedEntries.some(({ draft }) => draft.decision === "allow");
	const hasDenySelection = selectedEntries.some(({ draft }) => draft.decision === "deny");
	const hasSelectableUnmatched = parsed.segments.some((segment, index) => {
		const state = states[index];
		const draft = segmentDrafts[index];
		if (!state || !draft) return false;
		if (state.kind !== "unmatched" && state.kind !== "prompt") return false;
		if (isStatefulOrWrapperCommand(segment.command)) return false;
		return segmentAllowEligible(index, draft.pattern);
	});
	const canEnableCompound =
		parsed.isAndChain && allowCompoundCommands === false && hasAllowSelection && !hasDenySelection;

	const updateDraft = (index: number, patch: Partial<SegmentDraft>) => {
		setSegmentDrafts(prev => prev.map((item, i) => (i === index ? { ...item, ...patch } : item)));
	};

	const selectAllUnmatched = () => {
		setSegmentDrafts(prev =>
			prev.map((item, index) => {
				const segment = parsed.segments[index];
				const state = states[index];
				if (!segment || !state) return item;
				if (state.kind !== "unmatched" && state.kind !== "prompt") return item;
				if (isStatefulOrWrapperCommand(segment.command)) return item;
				if (!segmentAllowEligible(index, item.pattern)) return item;
				return { ...item, decision: "allow" };
			}),
		);
	};

	const clearSelections = () => {
		setSegmentDrafts(prev => prev.map(item => ({ ...item, decision: "none" })));
	};

	const handleSaveCompound = () => {
		const additions: BashPatternRule[] = selectedEntries.map(({ draft }) => ({
			match: normalizeBashPattern(draft.pattern),
			approval: draft.decision as BashPatternApproval,
		}));
		const commands = selectedEntries.map(({ index }) => parsed.segments[index]?.command ?? "");
		void saveRulesAndDecide(additions, !hasDenySelection, canEnableCompound && enableCompound, commands);
	};

	return (
		<div className="mt-3 rounded-lg border border-(--omp-border-muted) p-3">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<span className="text-omp-xs font-medium text-(--omp-text-secondary)">
					{t("approval.bash.compoundTitle", { count: parsed.segments.length })}
				</span>
				<div className="flex items-center gap-2">
					{hasSelectableUnmatched && (
						<button
							className="text-omp-xxs font-medium text-(--omp-accent) hover:underline disabled:opacity-40"
							disabled={saving}
							onClick={selectAllUnmatched}
							type="button"
						>
							{t("approval.bash.allowAllUnmatched")}
						</button>
					)}
					{selectedEntries.length > 0 && (
						<button
							className="text-omp-xxs text-(--omp-dim) hover:text-(--omp-text) disabled:opacity-40"
							disabled={saving}
							onClick={clearSelections}
							type="button"
						>
							{t("approval.bash.clearSelection")}
						</button>
					)}
				</div>
			</div>

			<div className="mt-2 flex max-h-[24vh] flex-col gap-2 overflow-y-auto pr-0.5">
				{parsed.segments.map((segment, index) => {
					const draft = segmentDrafts[index] ?? {
						pattern: normalizeBashPattern(segment.command),
						decision: "none" as SegmentDecision,
						suggestions: [],
					};
					const state = states[index] ?? { kind: "unmatched" as const };
					const allowEligible = segmentAllowEligible(index, draft.pattern);
					const nextSuggestion = draft.suggestions.find(
						item => item.pattern !== normalizeBashPattern(draft.pattern),
					);
					return (
						<div
							className="flex flex-col gap-1.5 rounded-md border border-(--omp-border-muted) px-2.5 py-2"
							key={`${index}-${segment.command}`}
						>
							<div className="flex flex-wrap items-center justify-between gap-1.5">
								<div className="flex min-w-0 items-center gap-1.5">
									<span className="font-mono text-omp-xxs tabular-nums text-(--omp-dim)">{index + 1}.</span>
									{state.kind === "allowed" ? (
										<Badge variant="success">
											<Check size={10} className="mr-0.5 inline" />
											{t("approval.bash.status.allowed")}
										</Badge>
									) : state.kind === "critical" ? (
										<Badge variant="error">
											<ShieldAlert size={10} className="mr-0.5 inline" />
											{t("approval.bash.status.critical")}
										</Badge>
									) : state.kind === "blocked" ? (
										<Badge variant="error">{t("approval.bash.status.denied")}</Badge>
									) : (
										<Badge variant="warning">{t("approval.bash.status.needsApproval")}</Badge>
									)}
									{state.detail && (
										<span className="truncate font-mono text-omp-xxs text-(--omp-dim)" title={state.detail}>
											{state.detail}
										</span>
									)}
								</div>
								<div className="flex shrink-0 items-center gap-1" role="group" aria-label={segment.command}>
									{(["none", "allow", "deny"] as const).map(choice => {
										const selected = draft.decision === choice;
										const disabledChoice = saving || (choice === "allow" && !allowEligible);
										const label =
											choice === "none"
												? t("approval.bash.segmentSkip")
												: choice === "allow"
													? t("settings.editors.approval.allow")
													: t("settings.editors.approval.deny");
										return (
											<button
												aria-pressed={selected}
												className={cx(
													"rounded border px-2 py-0.5 text-omp-xxs font-medium transition-colors disabled:opacity-40",
													selected && choice === "allow"
														? "border-(--omp-success)/60 bg-(--omp-success)/15 text-(--omp-success)"
														: selected && choice === "deny"
															? "border-(--omp-error)/60 bg-(--omp-error)/15 text-(--omp-error)"
															: selected
																? "border-(--omp-border-accent) bg-(--omp-selected-bg) text-(--omp-text)"
																: "border-(--omp-border-muted) text-(--omp-muted) hover:text-(--omp-text)",
												)}
												disabled={disabledChoice}
												key={choice}
												onClick={() => updateDraft(index, { decision: choice })}
												type="button"
											>
												{label}
											</button>
										);
									})}
								</div>
							</div>

							<div className="flex items-center gap-1.5">
								<input
									aria-label={t("approval.bash.segmentPatternLabel", { index: index + 1 })}
									className={INPUT_CLASS}
									disabled={saving}
									onChange={event => {
										const nextPattern = event.target.value;
										const clearAllow =
											draft.decision === "allow" && !segmentAllowEligible(index, nextPattern);
										updateDraft(index, {
											pattern: nextPattern,
											...(clearAllow ? { decision: "none" } : {}),
										});
									}}
									placeholder={t("settings.editors.bashPatterns.patternPlaceholder")}
									spellCheck={false}
									value={draft.pattern}
								/>
								{nextSuggestion && (
									<button
										className="shrink-0 rounded border border-(--omp-border-muted) px-1.5 py-1 font-mono text-omp-xxs text-(--omp-muted) transition-colors hover:border-(--omp-border-accent) hover:text-(--omp-text) disabled:opacity-40"
										disabled={saving}
										onClick={() => {
											const clearAllow =
												draft.decision === "allow" && !segmentAllowEligible(index, nextSuggestion.pattern);
											updateDraft(index, {
												pattern: nextSuggestion.pattern,
												...(clearAllow ? { decision: "none" } : {}),
											});
										}}
										title={nextSuggestion.pattern}
										type="button"
									>
										{nextSuggestion.kind === "prefix"
											? t("approval.bash.usePrefix")
											: t("approval.bash.useExact")}
									</button>
								)}
							</div>
						</div>
					);
				})}
			</div>

			{canEnableCompound && (
				<label className="mt-2 flex cursor-pointer items-center gap-2 text-omp-xs text-(--omp-text-secondary)">
					<input
						checked={enableCompound}
						disabled={saving}
						onChange={event => setEnableCompound(event.target.checked)}
						type="checkbox"
					/>
					<span>{t("approval.bash.enableCompoundToggle")}</span>
				</label>
			)}

			{!parsed.isAndChain && hasAllowSelection && (
				<p className="mt-2 text-omp-xxs leading-snug text-(--omp-dim)">{t("approval.bash.nonAndCompoundHint")}</p>
			)}

			{selectedEntries.length > 0 && (
				<div className="mt-2.5 flex justify-end">
					<Button
						disabled={saving}
						icon={hasDenySelection ? <Ban size={12} /> : <ShieldCheck size={12} />}
						loading={saving}
						onClick={handleSaveCompound}
						size="sm"
						variant={hasDenySelection ? "danger" : "primary"}
					>
						{hasDenySelection
							? t("approval.bash.saveRulesAndDeny", { count: selectedEntries.length })
							: t("approval.bash.saveRulesAndApprove", { count: selectedEntries.length })}
					</Button>
				</div>
			)}
		</div>
	);
}
