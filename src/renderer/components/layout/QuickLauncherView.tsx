/**
 * Standalone lightweight view rendered inside the floating Quick Launcher
 * window (`?quickLauncher=1`). Keeps startup instantaneous without booting
 * full chat/session stores.
 */
import { CornerDownLeft, Sparkles, X } from "lucide-react";
import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { useT } from "../../lib/i18n";
import { isImeKeyEvent } from "../../lib/ime";
import { formatPlatformShortcutText } from "../../lib/keymap";
import { watchSystemTheme } from "../../lib/theme";
import { applyThemeByName, getPersistedThemeSelection, type ThemeSelection } from "../../lib/themes";
import { initCustomThemes } from "../../stores/custom-themes";

export function QuickLauncherView() {
	const t = useT();
	const [prompt, setPrompt] = useState("");
	const [themeSelection, setThemeSelection] = useState<ThemeSelection>("light");
	const inputRef = useRef<HTMLTextAreaElement>(null);
	const submittingRef = useRef(false);

	useEffect(() => initCustomThemes(), []);

	useEffect(() => {
		let cancelled = false;
		let focusFrame = 0;
		const syncTheme = () => {
			void getPersistedThemeSelection()
				.then(selection => {
					if (cancelled) return;
					setThemeSelection(selection);
					applyThemeByName(selection, { persist: false, remember: false });
				})
				.catch(() => {});
		};
		const focusInput = () => {
			syncTheme();
			if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(focusFrame);
			focusFrame = requestAnimationFrame(() => {
				if (!cancelled) inputRef.current?.focus();
			});
		};
		focusInput();
		window.addEventListener("focus", focusInput);
		window.addEventListener("storage", syncTheme);
		return () => {
			cancelled = true;
			if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(focusFrame);
			window.removeEventListener("focus", focusInput);
			window.removeEventListener("storage", syncTheme);
		};
	}, []);

	useEffect(
		() =>
			watchSystemTheme(themeSelection === "system" ? "system" : "dark", () => {
				if (themeSelection === "system") applyThemeByName("system", { persist: false, remember: false });
			}),
		[themeSelection],
	);

	const dismiss = () => {
		setPrompt("");
		void Promise.resolve(window.omp?.quickLauncher?.toggle()).catch(() => {});
	};

	const submit = (autoSend: boolean) => {
		const trimmed = prompt.trim();
		if (!trimmed || submittingRef.current) return;
		submittingRef.current = true;
		setPrompt("");
		void Promise.resolve(window.omp?.quickLauncher?.submit({ prompt: trimmed, autoSend }))
			.catch(() => {
				setPrompt(current => current || trimmed);
			})
			.finally(() => {
				submittingRef.current = false;
			});
	};

	const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
		if (isImeKeyEvent(event)) return;
		if (event.key === "Escape") {
			event.preventDefault();
			dismiss();
			return;
		}
		if (event.key === "Enter" && !event.shiftKey) {
			event.preventDefault();
			submit(!(event.metaKey || event.ctrlKey));
		}
	};

	return (
		<div className="flex h-screen w-screen flex-col justify-between overflow-hidden border border-(--omp-border) bg-(--omp-bg-elevated) p-3 text-(--omp-text)">
			<div className="flex items-start gap-2.5">
				<Sparkles size={16} className="mt-1 shrink-0 text-(--omp-accent)" />
				<textarea
					aria-label={t("quickLauncher.placeholder")}
					autoFocus
					className="min-h-[78px] flex-1 resize-none bg-transparent text-omp-md leading-relaxed text-(--omp-text) outline-none placeholder:text-(--omp-dim)"
					onChange={e => setPrompt(e.target.value)}
					onKeyDown={onKeyDown}
					placeholder={t("quickLauncher.placeholder")}
					ref={inputRef}
					rows={3}
					value={prompt}
				/>
				<button
					aria-label={t("common.close")}
					className="rounded p-1 text-(--omp-dim) hover:bg-(--omp-selected-bg) hover:text-(--omp-text)"
					onClick={dismiss}
					type="button"
				>
					<X size={14} />
				</button>
			</div>
			<div className="flex items-center justify-between gap-2 border-t border-(--omp-border-muted) pt-2 text-omp-xs text-(--omp-dim)">
				<span>{formatPlatformShortcutText(t("quickLauncher.hint"))}</span>
				<div className="flex items-center gap-1.5">
					<button
						className="rounded border border-(--omp-border-muted) px-2 py-0.5 text-omp-xs text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-text) disabled:opacity-40"
						disabled={!prompt.trim()}
						onClick={() => submit(false)}
						type="button"
					>
						{t("quickLauncher.draft")}
					</button>
					<button
						className="inline-flex items-center gap-1 rounded bg-(--omp-accent) px-2.5 py-0.5 text-omp-xs font-medium text-white hover:opacity-90 disabled:opacity-40"
						disabled={!prompt.trim()}
						onClick={() => submit(true)}
						type="button"
					>
						<CornerDownLeft size={11} />
						{t("quickLauncher.send")}
					</button>
				</div>
			</div>
		</div>
	);
}
