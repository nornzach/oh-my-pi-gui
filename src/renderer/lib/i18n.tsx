import {
	createContext,
	type ReactNode,
	useCallback,
	useContext,
	useEffect,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { isLanguage, type Language, languageDetails, languageFromLocale } from "../../shared/languages";
import { en } from "../locales/en";

export type Locale = Record<string, string>;
export type Lang = Language;

const LOCALES: Partial<Record<Lang, Locale>> = { en };
const LOCALE_PROMISES: Partial<Record<Lang, Promise<Locale>>> = {};
let localeVersion = 0;
const localeListeners = new Set<() => void>();

function notifyLocaleLoaded(): void {
	localeVersion += 1;
	for (const listener of localeListeners) listener();
}

function subscribeLocales(listener: () => void): () => void {
	localeListeners.add(listener);
	return () => localeListeners.delete(listener);
}

function getLocaleVersion(): number {
	return localeVersion;
}

export function ensureLocaleLoaded(lang: Lang): Promise<Locale> {
	const existing = LOCALES[lang];
	if (existing) return Promise.resolve(existing);
	const inFlight = LOCALE_PROMISES[lang];
	if (inFlight) return inFlight;
	let load: Promise<Locale>;
	switch (lang) {
		case "zh":
			load = import("../locales/zh").then(m => m.zh);
			break;
		case "ko":
			load = import("../locales/ko").then(m => m.ko);
			break;
		case "ru":
			load = import("../locales/ru").then(m => m.ru);
			break;
		case "th":
			load = import("../locales/th").then(m => m.th);
			break;
		default:
			return Promise.resolve(en);
	}
	const tracked = load
		.then(locale => {
			LOCALES[lang] = locale;
			notifyLocaleLoaded();
			return locale;
		})
		.catch(() => {
			delete LOCALE_PROMISES[lang];
			return en;
		});
	LOCALE_PROMISES[lang] = tracked;
	return tracked;
}

export function ensureAllLocalesLoaded(): Promise<Locale[]> {
	return Promise.all((["zh", "ko", "ru", "th"] as const).map(ensureLocaleLoaded));
}

const LANG_KEY = "omp.lang";

export function localizedLabels(key: string): string[] {
	// Trigger background loading for settings search across all languages while returning loaded dictionaries synchronously.
	if (!LOCALES.zh || !LOCALES.ko || !LOCALES.ru || !LOCALES.th) {
		void ensureAllLocalesLoaded();
	}
	const out: string[] = [];
	for (const locale of Object.values(LOCALES)) {
		if (locale) out.push(locale[key] ?? "");
	}
	return out;
}

function readStoredLanguage(): Lang | undefined {
	try {
		const stored = localStorage.getItem(LANG_KEY);
		return isLanguage(stored) ? stored : undefined;
	} catch {
		return undefined;
	}
}

function storeLanguage(lang: Lang): void {
	try {
		localStorage.setItem(LANG_KEY, lang);
	} catch {
		/* ignore */
	}
}

export function getCurrentLanguage(): Lang {
	const stored = readStoredLanguage();
	if (stored) return stored;
	const nav = typeof navigator !== "undefined" ? (navigator.language ?? "en") : "en";
	return languageFromLocale(nav);
}

export function getFormattingLocale(): string {
	return languageDetails(getCurrentLanguage()).locale;
}

function translateForLang(lang: Lang, key: string, params?: Record<string, string | number>): string {
	const locale = LOCALES[lang];
	if (!locale && lang !== "en") {
		void ensureLocaleLoaded(lang);
	}
	let str = locale?.[key] ?? en[key] ?? key;
	if (params) {
		for (const [k, v] of Object.entries(params)) {
			str = str.replaceAll(`{${k}}`, () => String(v));
		}
	}
	return str;
}

// Kick off active non-English locale immediately in production; preload all in Vitest so sync tests stay instant.
if (import.meta.env.MODE === "test") {
	await ensureAllLocalesLoaded();
} else if (typeof window !== "undefined") {
	const initial = getCurrentLanguage();
	if (initial !== "en") void ensureLocaleLoaded(initial);
}

/**
 * Non-React translation for services/watchers (voice, notifications) that
 * cannot call the `useT` hook. Re-reads the persisted lang on every call so
 * runtime language switches apply without a subscription.
 */
export function translate(key: string, params?: Record<string, string | number>): string {
	return translateForLang(getCurrentLanguage(), key, params);
}

interface I18nContextValue {
	lang: Lang;
	setLang: (lang: Lang) => void;
	t: (key: string, params?: Record<string, string | number>) => string;
}

const I18nContext = createContext<I18nContextValue | null>(null);

export function I18nProvider({ children }: { children: ReactNode }) {
	const [lang, setLangState] = useState<Lang>(getCurrentLanguage);
	const loadedRev = useSyncExternalStore(subscribeLocales, getLocaleVersion, getLocaleVersion);
	const userSelected = useRef(false);

	useEffect(() => {
		if (lang !== "en") void ensureLocaleLoaded(lang);
	}, [lang]);

	useEffect(() => {
		const prefs = window.omp?.prefs;
		if (!prefs) return;
		const stored = readStoredLanguage();
		let cancelled = false;
		const unsubscribe = prefs.onLanguageChanged?.(value => {
			userSelected.current = true;
			storeLanguage(value);
			setLangState(value);
		});
		void prefs
			.get("language")
			.then(value => {
				if (cancelled || userSelected.current) return;
				if (isLanguage(value)) {
					storeLanguage(value);
					setLangState(value);
				} else if (stored) {
					void prefs.set("language", stored).catch(() => {});
				}
			})
			.catch(() => {});
		return () => {
			cancelled = true;
			unsubscribe?.();
		};
	}, []);

	useEffect(() => {
		document.documentElement.lang = lang;
		const onStorage = (event: StorageEvent) => {
			if (event.key === LANG_KEY && isLanguage(event.newValue)) {
				userSelected.current = true;
				setLangState(event.newValue);
			}
		};
		window.addEventListener("storage", onStorage);
		return () => window.removeEventListener("storage", onStorage);
	}, [lang]);

	const setLang = useCallback((next: Lang) => {
		userSelected.current = true;
		setLangState(next);
		storeLanguage(next);
		void window.omp?.prefs?.set("language", next).catch(() => {});
	}, []);

	// biome-ignore lint/correctness/useExhaustiveDependencies: loadedRev refreshes t() once a lazy locale chunk resolves.
	const t = useCallback(
		(key: string, params?: Record<string, string | number>): string => translateForLang(lang, key, params),
		[lang, loadedRev],
	);

	const value = useMemo(() => ({ lang, setLang, t }), [lang, setLang, t]);

	return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useT(): (key: string, params?: Record<string, string | number>) => string {
	const ctx = useContext(I18nContext);
	if (!ctx) throw new Error("useT must be used within I18nProvider");
	return ctx.t;
}

export function useLang(): { lang: Lang; setLang: (lang: Lang) => void } {
	const ctx = useContext(I18nContext);
	if (!ctx) throw new Error("useLang must be used within I18nProvider");
	return { lang: ctx.lang, setLang: ctx.setLang };
}
