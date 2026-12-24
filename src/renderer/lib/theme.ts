/**
 * Theme application for the omp GUI.
 *
 * Single source of truth for design tokens is the stylesheets
 * `theme-dark.css` (`:root`) and `theme-light.css` (`:root[data-theme="light"]`).
 * This module only resolves the mode and flips the `data-theme` attribute;
 * it holds no color values itself.
 */

export type ThemeMode = "dark" | "light" | "system";
export type ResolvedTheme = "dark" | "light";

export const THEME_SCHEME_STORAGE_KEY = "omp.themeScheme";
/** The chosen theme's window background, painted by pre-paint.js before the theme loads. */
export const THEME_BACKGROUND_STORAGE_KEY = "omp.themeBackground";
/** Pre-paint mirrors for layout/typography so cold start never flashes narrow→wide or 15px→saved. */
export const CHAT_WIDTH_STORAGE_KEY = "omp.chatWidth";
export const FONT_SIZE_STORAGE_KEY = "omp.fontSize";
export const COMPACT_DENSITY_STORAGE_KEY = "omp.compactDensity";
export const INTERFACE_FONT_STORAGE_KEY = "omp.interfaceFont";
export const CODE_FONT_STORAGE_KEY = "omp.codeFont";

export type FontFamilyPreference = "interfaceFont" | "codeFont";

const FONT_FAMILY_STORAGE_KEYS: Record<FontFamilyPreference, string> = {
	interfaceFont: INTERFACE_FONT_STORAGE_KEY,
	codeFont: CODE_FONT_STORAGE_KEY,
};

export function normalizeFontFamily(value: unknown): string {
	if (typeof value !== "string") return "";
	return value
		.replace(/[\u0000-\u001f\u007f]/g, "")
		.trim()
		.slice(0, 120);
}

/** Synchronous boot mode mirrored by pre-paint.js before preferences IPC exists. */
export function readPrepaintThemeMode(): ThemeMode {
	if (typeof window === "undefined") return "light";
	try {
		const value = window.localStorage?.getItem(THEME_SCHEME_STORAGE_KEY);
		return value === "dark" || value === "light" || value === "system" ? value : "light";
	} catch {
		return "light";
	}
}

export function readPrepaintChatWidth(): "standard" | "wide" | "full" {
	if (typeof window === "undefined") return "standard";
	try {
		const value = window.localStorage?.getItem(CHAT_WIDTH_STORAGE_KEY);
		return value === "wide" || value === "full" ? value : "standard";
	} catch {
		return "standard";
	}
}

export function readPrepaintFontSize(): number {
	if (typeof window === "undefined") return 15;
	try {
		const raw = window.localStorage?.getItem(FONT_SIZE_STORAGE_KEY);
		const parsed = raw ? Number(raw) : Number.NaN;
		return Number.isFinite(parsed) && parsed >= 10 && parsed <= 20 ? Math.round(parsed) : 15;
	} catch {
		return 15;
	}
}

export function readPrepaintFontFamily(preference: FontFamilyPreference): string {
	if (typeof window === "undefined") return "";
	try {
		return normalizeFontFamily(window.localStorage?.getItem(FONT_FAMILY_STORAGE_KEYS[preference]));
	} catch {
		return "";
	}
}

export function readPrepaintCompactDensity(): boolean {
	if (typeof window === "undefined") return false;
	try {
		return window.localStorage?.getItem(COMPACT_DENSITY_STORAGE_KEY) === "tight";
	} catch {
		return false;
	}
}

function getDarkMedia(): MediaQueryList | null {
	if (typeof window === "undefined" || typeof window.matchMedia !== "function") return null;
	return window.matchMedia("(prefers-color-scheme: dark)");
}

/** Resolve "system" against the OS preference; identity otherwise. */
export function resolveTheme(mode: ThemeMode): ResolvedTheme {
	return mode === "system" ? (getDarkMedia()?.matches ? "dark" : "light") : mode;
}

/**
 * Removes any inline `--omp-*` token overrides from <html> so the stylesheet
 * themes (theme-dark.css / theme-light.css) take over again.
 */
export function clearInlineThemeTokens(): void {
	const style = document.documentElement.style;
	const toRemove: string[] = [];
	for (let i = 0; i < style.length; i++) {
		const prop = style[i];
		if (prop?.startsWith("--omp-")) toRemove.push(prop);
	}
	for (const prop of toRemove) style.removeProperty(prop);
}

let lastAppliedMode: ThemeMode | null = null;
let customTokensActive = false;
let themeSwitchDepth = 0;
let themeSwitchGeneration = 0;
let themeSwitchRafId: number | null = null;

/**
 * Freezes CSS transitions across the document (`data-theme-switching="true"`)
 * while theme attributes and tokens are mutated, forces a single style flush
 * so the new palette commits without interpolating from the old one, and clears
 * the freeze on the next animation frame. Re-entrant so `applyThemeByName`
 * wraps both `applyTheme` and inline token writes in one flush.
 */
export function withThemeTransitionFreeze(apply: () => void): void {
	const root = document.documentElement;
	themeSwitchGeneration++;
	if (themeSwitchRafId !== null && typeof cancelAnimationFrame === "function") {
		cancelAnimationFrame(themeSwitchRafId);
	}
	themeSwitchRafId = null;
	if (themeSwitchDepth === 0) {
		root.dataset.themeSwitching = "true";
	}
	themeSwitchDepth++;
	try {
		apply();
	} finally {
		themeSwitchDepth--;
		if (themeSwitchDepth === 0) {
			// Single synchronous style flush while transitions are suppressed.
			void root.offsetHeight;
			if (typeof requestAnimationFrame === "function") {
				const generation = themeSwitchGeneration;
				themeSwitchRafId = requestAnimationFrame(() => {
					if (generation !== themeSwitchGeneration) return;
					themeSwitchRafId = null;
					delete root.dataset.themeSwitching;
				});
			} else {
				delete root.dataset.themeSwitching;
			}
		}
	}
}

/**
 * Marks a full custom token set (lib/themes.ts) as applied on top of the given
 * base scheme. While active, re-applying the SAME mode (e.g. the App effect
 * re-firing on an unrelated font-size change) keeps the custom tokens instead
 * of clearing them. Switching to a different mode still clears, so explicit
 * dark/light/system switches always win.
 */
export function markCustomThemeTokens(scheme: ResolvedTheme): void {
	lastAppliedMode = scheme;
	customTokensActive = true;
}

export interface ApplyThemeOptions {
	/** Skip clearing existing `--omp-*` inline tokens when the caller immediately overwrites all of them. */
	preserveInlineTokens?: boolean;
}

/**
 * Applies the theme by setting `data-theme` on <html>. Also mirrors the
 * resolved scheme into inline `color-scheme` (matching pre-paint.js) and the
 * `color-scheme` meta so native controls and scrollbars match. Clears custom
 * inline token overrides unless this is a same-mode re-fire while a custom
 * theme is active (see markCustomThemeTokens) or `preserveInlineTokens` is set.
 */
export function applyTheme(mode: ThemeMode, options?: ApplyThemeOptions): void {
	withThemeTransitionFreeze(() => {
		const isSameModeRefire = customTokensActive && mode === lastAppliedMode;
		lastAppliedMode = mode;
		if (!isSameModeRefire) {
			customTokensActive = false;
			if (!options?.preserveInlineTokens) clearInlineThemeTokens();
		}
		const resolved = resolveTheme(mode);
		const root = document.documentElement;
		const style = root.style;
		style.removeProperty("background-color");
		style.colorScheme = resolved;
		root.setAttribute("data-theme", resolved);
		let meta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
		if (!meta) {
			meta = document.createElement("meta");
			meta.name = "color-scheme";
			document.head.append(meta);
		}
		meta.content = resolved;
	});
}

/**
 * Scale the reading and UI typography together; spacing remains a separate preference.
 */
export function applyFontSize(size: number): void {
	document.body.style.fontSize = `${size}px`;
	document.documentElement.style.setProperty("--gui-font-size", `${size}px`);
	try {
		window.localStorage?.setItem(FONT_SIZE_STORAGE_KEY, String(size));
	} catch {
		// localStorage unavailable in restricted contexts
	}
}

export function applyFontFamilies(interfaceFont: string, codeFont: string): void {
	const style = document.documentElement.style;
	const interfaceFamily = normalizeFontFamily(interfaceFont);
	const codeFamily = normalizeFontFamily(codeFont);
	if (interfaceFamily) {
		const quoted = `"${interfaceFamily.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
		const cjkFallback =
			document.documentElement.lang === "ko"
				? '"Apple SD Gothic Neo", "Malgun Gothic"'
				: '"PingFang SC", "Microsoft YaHei"';
		const stack = `${quoted}, -apple-system, BlinkMacSystemFont, "Inter Variable", ${cjkFallback}, "Segoe UI", system-ui, sans-serif`;
		style.setProperty("--font-body", stack);
		style.setProperty("--font-display", stack);
	} else {
		style.removeProperty("--font-body");
		style.removeProperty("--font-display");
	}
	if (codeFamily) {
		const quoted = `"${codeFamily.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
		style.setProperty(
			"--font-mono",
			`${quoted}, ui-monospace, "SF Mono", SFMono-Regular, "JetBrains Mono", "Cascadia Code", Menlo, monospace`,
		);
	} else {
		style.removeProperty("--font-mono");
	}
	try {
		for (const [preference, family] of [
			["interfaceFont", interfaceFamily],
			["codeFont", codeFamily],
		] as const) {
			const key = FONT_FAMILY_STORAGE_KEYS[preference];
			if (family) window.localStorage?.setItem(key, family);
			else window.localStorage?.removeItem(key);
		}
	} catch {
		// localStorage unavailable in restricted contexts
	}
}

/**
 * Apply the reading-column width mode (`standard` / `wide` / `full`) on <html>
 * so transcript widens cleanly while the composer keeps a comfortable ceiling.
 */
export function applyChatWidth(width: "standard" | "wide" | "full"): void {
	if (width === "standard") {
		document.documentElement.removeAttribute("data-chat-width");
	} else {
		document.documentElement.setAttribute("data-chat-width", width);
	}
	try {
		window.localStorage?.setItem(CHAT_WIDTH_STORAGE_KEY, width);
	} catch {
		// localStorage unavailable in restricted contexts
	}
}

/**
 * Mirror density preference on <html> and into localStorage for pre-paint.
 */
export function applyCompactDensity(compact: boolean): void {
	const value = compact ? "tight" : "comfortable";
	document.documentElement.dataset.density = value;
	try {
		window.localStorage?.setItem(COMPACT_DENSITY_STORAGE_KEY, value);
	} catch {
		// localStorage unavailable in restricted contexts
	}
}

/**
 * Subscribes to OS theme changes and re-applies while in "system" mode.
 * Returns an unsubscribe function.
 */
export function watchSystemTheme(mode: ThemeMode, onResolved: (theme: ResolvedTheme) => void): () => void {
	const darkMedia = getDarkMedia();
	if (mode !== "system" || !darkMedia) return () => {};
	const handler = (e: MediaQueryListEvent) => onResolved(e.matches ? "dark" : "light");
	darkMedia.addEventListener("change", handler);
	return () => darkMedia.removeEventListener("change", handler);
}
