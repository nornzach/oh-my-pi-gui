/**
 * Visual row editor for `bash.patterns`: ordered `{ match, approval, env? }`
 * rules evaluated top-to-bottom (first match wins, `*` is the only wildcard).
 *
 * Layering safety: edits only the global rules (`provenance.globalValue`) and
 * displays any higher-layer (`project` / `overlay` / `runtime`) rules as a
 * read-only section above so editing never promotes untrusted project rules
 * into operator global config or loops on `merge: "prepend"` duplicates.
 * Includes inline `env` editing and a Raw JSON mode toggle for power users.
 */

import { ChevronDown, ChevronUp, Code2, List, Plus, X } from "lucide-react";
import { Fragment, useRef, useState } from "react";
import type { SettingProvenance } from "../../../../shared/rpc-types";
import {
	type BashPatternApproval,
	type BashPatternRule,
	normalizeBashPattern,
	resolveBashPatternLayers,
} from "../../../lib/bash-patterns";
import { useT } from "../../../lib/i18n";
import { isImeKeyEvent } from "../../../lib/ime";
import { Button, TextArea } from "../../common";

export interface BashPatternsEditorProps {
	value: unknown;
	provenance?: SettingProvenance;
	/** Commit the global `bash.patterns` array; returns `false` when the write failed so local drafts stay intact. */
	onCommit: (value: unknown) => Promise<boolean> | boolean | undefined;
	disabled?: boolean;
}

const INPUT_CLASS =
	"rounded-md border border-(--omp-input-border) bg-(--omp-input-bg) px-2 py-1 font-mono text-omp-sm text-(--omp-text) outline-none transition-colors focus:border-(--omp-input-focus-border)";

const APPROVAL_OPTIONS: readonly BashPatternApproval[] = ["allow", "prompt", "deny"];

function hasDuplicateMatch(rules: readonly BashPatternRule[], candidate: string, excludeIndex?: number): boolean {
	const normalized = normalizeBashPattern(candidate);
	if (!normalized) return false;
	return rules.some((rule, index) => index !== excludeIndex && normalizeBashPattern(rule.match) === normalized);
}

function parseEnvList(input: string): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const part of input.split(/[\s,]+/u)) {
		const name = part.trim();
		if (name && !seen.has(name)) {
			seen.add(name);
			out.push(name);
		}
	}
	return out;
}

export function BashPatternsEditor({ value, provenance, onCommit, disabled }: BashPatternsEditorProps) {
	const t = useT();
	const layers = resolveBashPatternLayers(value, provenance);
	const rules = layers.globalRules;
	const [editingRow, setEditingRow] = useState<{ index: number; value: string } | null>(null);
	const [editingEnvRow, setEditingEnvRow] = useState<{ index: number; value: string } | null>(null);
	const [draft, setDraft] = useState<{ match: string; approval: BashPatternApproval } | null>(null);
	const [collision, setCollision] = useState<{ row: number | "draft"; typed: string } | null>(null);
	const [rawMode, setRawMode] = useState(false);
	const [rawDraft, setRawDraft] = useState<string | null>(null);
	const [rawError, setRawError] = useState<string | null>(null);
	const skipNextMatchBlurRef = useRef(false);

	const approvalLabel = (approval: BashPatternApproval): string => t(`settings.editors.approval.${approval}`);

	const runCommit = async (next: unknown): Promise<boolean> => {
		const outcome = await onCommit(next);
		return outcome !== false;
	};

	const updateRule = async (index: number, patch: Partial<BashPatternRule>): Promise<boolean> => {
		const next = rules.map((rule, i) => {
			if (i !== index) return rule;
			const merged: BashPatternRule = { ...rule, ...patch };
			if (!merged.env || merged.env.length === 0) {
				const { env: _env, ...withoutEnv } = merged;
				return withoutEnv;
			}
			return merged;
		});
		return runCommit(next);
	};

	const removeRule = (index: number) => {
		setCollision(null);
		setEditingRow(null);
		setEditingEnvRow(null);
		void runCommit(rules.filter((_, i) => i !== index));
	};

	const moveRule = (index: number, delta: -1 | 1) => {
		const target = index + delta;
		if (target < 0 || target >= rules.length) return;
		setCollision(null);
		setEditingRow(null);
		setEditingEnvRow(null);
		const next = [...rules];
		const [item] = next.splice(index, 1);
		if (!item) return;
		next.splice(target, 0, item);
		void runCommit(next);
	};

	const commitRowMatch = async (index: number, typedValue: string) => {
		const current = rules[index];
		if (!current) {
			setEditingRow(null);
			return;
		}
		const nextMatch = normalizeBashPattern(typedValue);
		if (!nextMatch || nextMatch === current.match) {
			setCollision(prev => (prev?.row === index ? null : prev));
			setEditingRow(null);
			return;
		}
		if (hasDuplicateMatch(rules, nextMatch, index)) {
			setCollision({ row: index, typed: nextMatch });
			return;
		}
		setCollision(null);
		const ok = await updateRule(index, { match: nextMatch });
		if (ok) setEditingRow(null);
	};

	const commitRowEnv = async (index: number, typedValue: string) => {
		const env = parseEnvList(typedValue);
		const ok = await updateRule(index, { env: env.length > 0 ? env : undefined });
		if (ok) setEditingEnvRow(null);
	};

	const commitDraft = async (candidate: { match: string; approval: BashPatternApproval }) => {
		const normalized = normalizeBashPattern(candidate.match);
		if (!normalized) return;
		if (hasDuplicateMatch(rules, normalized)) {
			setCollision({ row: "draft", typed: normalized });
			return;
		}
		setCollision(null);
		const ok = await runCommit([...rules, { match: normalized, approval: candidate.approval }]);
		if (ok) setDraft(null);
	};

	const baseRawJson = JSON.stringify(provenance ? (provenance.globalValue ?? []) : (value ?? []), null, 2);

	const commitRawJson = async () => {
		const text = rawDraft ?? baseRawJson;
		let parsed: unknown;
		try {
			parsed = JSON.parse(text);
		} catch {
			setRawError(t("settings.editors.errInvalidJson"));
			return;
		}
		if (!Array.isArray(parsed)) {
			setRawError(t("settings.editors.errJsonArray"));
			return;
		}
		setRawError(null);
		const ok = await runCommit(parsed);
		if (ok) setRawDraft(null);
	};

	if (rawMode) {
		const currentRaw = rawDraft ?? baseRawJson;
		const dirty = rawDraft !== null && rawDraft !== baseRawJson;
		return (
			<div className="flex w-full flex-col gap-2">
				<div data-owns-escape>
					<TextArea
						autoGrow
						compact
						disabled={disabled}
						error={rawError ?? undefined}
						mono
						onChange={event => {
							setRawDraft(event.target.value);
							setRawError(null);
						}}
						rows={4}
						spellCheck={false}
						value={currentRaw}
					/>
				</div>
				<div className="flex items-center justify-between gap-2">
					<button
						className="inline-flex items-center gap-1 text-omp-xs text-(--omp-muted) hover:text-(--omp-text)"
						onClick={() => {
							setRawMode(false);
							setRawDraft(null);
							setRawError(null);
						}}
						type="button"
					>
						<List size={12} /> {t("settings.editors.bashPatterns.visualMode")}
					</button>
					<div className="flex items-center gap-1.5">
						{dirty && (
							<Button
								onClick={() => {
									setRawDraft(null);
									setRawError(null);
								}}
								size="sm"
								type="button"
								variant="ghost"
							>
								{t("common.reset")}
							</Button>
						)}
						<Button
							disabled={!dirty || disabled}
							onClick={() => void commitRawJson()}
							size="sm"
							type="button"
							variant="secondary"
						>
							{t("common.apply")}
						</Button>
					</div>
				</div>
			</div>
		);
	}

	return (
		<div className="flex w-full flex-col gap-1.5">
			{layers.higherLayer && (layers.inheritedRules.length > 0 || layers.globalReplaced) && (
				<div className="mb-1 flex flex-col gap-1 rounded-md border border-(--omp-border-muted) px-2.5 py-2">
					<span className="text-omp-xxs font-medium text-(--omp-warning)">
						{layers.globalReplaced
							? t("settings.editors.bashPatterns.globalReplaced", { layer: layers.higherLayer })
							: t("settings.editors.bashPatterns.inheritedTitle", { layer: layers.higherLayer })}
					</span>
					{layers.inheritedRules.map((rule, idx) => (
						<div
							className="flex items-center justify-between gap-2 text-omp-xs text-(--omp-muted)"
							key={`${rule.match}-${idx}`}
						>
							<span className="min-w-0 truncate font-mono">{rule.match}</span>
							<span className="shrink-0 rounded border border-(--omp-border-muted) px-1.5 py-0.5 text-omp-xxs">
								{approvalLabel(rule.approval)}
							</span>
						</div>
					))}
				</div>
			)}

			{rules.length === 0 && !draft && (
				<span className="text-omp-xs text-(--omp-dim)">{t("settings.editors.bashPatterns.empty")}</span>
			)}

			{rules.map((rule, index) => {
				const isEditing = editingRow?.index === index;
				const rowValue = isEditing ? editingRow.value : rule.match;
				const isEditingEnv = editingEnvRow?.index === index;
				return (
					<Fragment key={`${rule.match}\u0000${index}`}>
						<div className="flex flex-col gap-1">
							<div className="flex items-center gap-1.5">
								{!disabled && rules.length > 1 && (
									<div className="flex shrink-0 items-center">
										<button
											aria-label={t("settings.editors.bashPatterns.moveUp")}
											className="rounded p-0.5 text-(--omp-dim) transition-colors hover:bg-(--omp-bg-tertiary) hover:text-(--omp-text) disabled:opacity-30"
											disabled={index === 0}
											onClick={() => moveRule(index, -1)}
											title={t("settings.editors.bashPatterns.moveUp")}
											type="button"
										>
											<ChevronUp size={12} />
										</button>
										<button
											aria-label={t("settings.editors.bashPatterns.moveDown")}
											className="rounded p-0.5 text-(--omp-dim) transition-colors hover:bg-(--omp-bg-tertiary) hover:text-(--omp-text) disabled:opacity-30"
											disabled={index === rules.length - 1}
											onClick={() => moveRule(index, 1)}
											title={t("settings.editors.bashPatterns.moveDown")}
											type="button"
										>
											<ChevronDown size={12} />
										</button>
									</div>
								)}
								<input
									aria-label={t("settings.editors.bashPatterns.patternLabel")}
									className={`${INPUT_CLASS} min-w-0 flex-1`}
									data-owns-escape
									disabled={disabled}
									onBlur={() => {
										if (skipNextMatchBlurRef.current) {
											skipNextMatchBlurRef.current = false;
											return;
										}
										if (isEditing) void commitRowMatch(index, editingRow.value);
									}}
									onChange={event => {
										setCollision(prev => (prev?.row === index ? null : prev));
										setEditingRow({ index, value: event.target.value });
									}}
									onFocus={() => {
										if (!isEditing) setEditingRow({ index, value: rule.match });
									}}
									onKeyDown={event => {
										if (isImeKeyEvent(event)) return;
										if (event.key === "Enter") {
											event.preventDefault();
											skipNextMatchBlurRef.current = true;
											void commitRowMatch(index, rowValue);
											event.currentTarget.blur();
										} else if (event.key === "Escape") {
											event.preventDefault();
											event.stopPropagation();
											skipNextMatchBlurRef.current = true;
											setCollision(prev => (prev?.row === index ? null : prev));
											setEditingRow(null);
											event.currentTarget.blur();
										}
									}}
									placeholder={t("settings.editors.bashPatterns.patternPlaceholder")}
									spellCheck={false}
									value={rowValue}
								/>
								<select
									aria-label={t("settings.editors.bashPatterns.actionLabel")}
									className={`${INPUT_CLASS} w-28 shrink-0 font-sans`}
									disabled={disabled}
									onChange={event => {
										void updateRule(index, { approval: event.target.value as BashPatternApproval });
									}}
									value={rule.approval}
								>
									{APPROVAL_OPTIONS.map(option => (
										<option key={option} value={option}>
											{approvalLabel(option)}
										</option>
									))}
								</select>
								{!disabled && (
									<button
										aria-label={t("settings.editors.bashPatterns.editEnv")}
										className="shrink-0 rounded border border-(--omp-border-muted) px-1.5 py-1 font-mono text-omp-xxs text-(--omp-dim) transition-colors hover:border-(--omp-border-accent) hover:text-(--omp-text)"
										onClick={() =>
											setEditingEnvRow(isEditingEnv ? null : { index, value: (rule.env ?? []).join(", ") })
										}
										title={t("settings.editors.bashPatterns.editEnv")}
										type="button"
									>
										env
									</button>
								)}
								{!disabled && (
									<button
										aria-label={t("settings.editors.kvRemove")}
										className="shrink-0 text-(--omp-dim) hover:text-(--omp-error)"
										onClick={() => removeRule(index)}
										type="button"
									>
										<X size={13} />
									</button>
								)}
							</div>
							{isEditingEnv && !disabled ? (
								<div className="flex items-center gap-1.5 pl-1">
									<span className="shrink-0 text-omp-xxs text-(--omp-dim)">
										{t("settings.editors.bashPatterns.envLabel")}
									</span>
									<input
										aria-label={t("settings.editors.bashPatterns.editEnv")}
										autoFocus
										className={`${INPUT_CLASS} min-w-0 flex-1 text-omp-xs`}
										data-owns-escape
										onBlur={() => void commitRowEnv(index, editingEnvRow.value)}
										onChange={event => setEditingEnvRow({ index, value: event.target.value })}
										onKeyDown={event => {
											if (isImeKeyEvent(event)) return;
											if (event.key === "Enter") {
												event.preventDefault();
												void commitRowEnv(index, editingEnvRow.value);
											} else if (event.key === "Escape") {
												event.preventDefault();
												event.stopPropagation();
												setEditingEnvRow(null);
											}
										}}
										placeholder={t("settings.editors.bashPatterns.envPlaceholder")}
										spellCheck={false}
										value={editingEnvRow.value}
									/>
								</div>
							) : rule.env && rule.env.length > 0 ? (
								<div className="flex flex-wrap items-center gap-1 pl-1">
									<span className="text-omp-xxs text-(--omp-dim)">
										{t("settings.editors.bashPatterns.envLabel")}
									</span>
									{rule.env.map(name => (
										<span
											className="rounded border border-(--omp-border-muted) px-1.5 py-0.5 font-mono text-omp-xxs text-(--omp-muted)"
											key={name}
										>
											{name}
										</span>
									))}
								</div>
							) : null}
						</div>
						{collision?.row === index && (
							<span className="pl-1 text-omp-xs text-(--omp-error)">
								{t("settings.editors.bashPatterns.duplicate", { pattern: collision.typed })}
							</span>
						)}
					</Fragment>
				);
			})}

			{draft && !disabled && (
				<>
					<div className="flex items-center gap-1.5">
						<input
							aria-label={t("settings.editors.bashPatterns.patternLabel")}
							autoFocus
							className={`${INPUT_CLASS} min-w-0 flex-1`}
							data-owns-escape
							onChange={event => {
								setCollision(null);
								setDraft({ ...draft, match: event.target.value });
							}}
							onKeyDown={event => {
								if (isImeKeyEvent(event)) return;
								if (event.key === "Enter") {
									event.preventDefault();
									void commitDraft(draft);
								} else if (event.key === "Escape") {
									event.preventDefault();
									event.stopPropagation();
									setCollision(null);
									setDraft(null);
								}
							}}
							placeholder={t("settings.editors.bashPatterns.patternPlaceholder")}
							spellCheck={false}
							value={draft.match}
						/>
						<select
							aria-label={t("settings.editors.bashPatterns.actionLabel")}
							className={`${INPUT_CLASS} w-28 shrink-0 font-sans`}
							onChange={event => setDraft({ ...draft, approval: event.target.value as BashPatternApproval })}
							value={draft.approval}
						>
							{APPROVAL_OPTIONS.map(option => (
								<option key={option} value={option}>
									{approvalLabel(option)}
								</option>
							))}
						</select>
						<button
							className="shrink-0 rounded-md border border-(--omp-border-accent) bg-(--omp-selected-bg) px-2 py-1 text-omp-xs font-medium text-(--omp-text) transition-colors hover:opacity-90 disabled:opacity-40"
							disabled={normalizeBashPattern(draft.match).length === 0}
							onClick={() => void commitDraft(draft)}
							type="button"
						>
							{t("settings.editors.bashPatterns.confirmAdd")}
						</button>
						<button
							aria-label={t("common.cancel")}
							className="shrink-0 text-(--omp-dim) hover:text-(--omp-error)"
							onClick={() => {
								setCollision(null);
								setDraft(null);
							}}
							type="button"
						>
							<X size={13} />
						</button>
					</div>
					{collision?.row === "draft" && (
						<span className="pl-1 text-omp-xs text-(--omp-error)">
							{t("settings.editors.bashPatterns.duplicate", { pattern: collision.typed })}
						</span>
					)}
				</>
			)}

			<div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
				<div className="flex items-center gap-2">
					{!disabled && !draft && (
						<button
							className="inline-flex w-fit items-center gap-1 rounded-md border border-(--omp-border-muted) px-2 py-1 text-omp-sm text-(--omp-muted) transition-colors hover:bg-(--omp-bg-tertiary) hover:text-(--omp-text)"
							onClick={() => {
								setCollision(null);
								setDraft({ match: "", approval: "allow" });
							}}
							type="button"
						>
							<Plus size={11} /> {t("settings.editors.bashPatterns.add")}
						</button>
					)}
					{!disabled && (
						<button
							className="inline-flex items-center gap-1 text-omp-xxs text-(--omp-dim) hover:text-(--omp-text)"
							onClick={() => {
								setRawDraft(null);
								setRawError(null);
								setRawMode(true);
							}}
							type="button"
						>
							<Code2 size={11} /> {t("settings.editors.bashPatterns.rawJson")}
						</button>
					)}
				</div>
				<span className="text-omp-xxs text-(--omp-dim)">{t("settings.editors.bashPatterns.hint")}</span>
			</div>
		</div>
	);
}
