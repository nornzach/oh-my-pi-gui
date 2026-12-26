import { Mic, MicOff, PhoneOff } from "lucide-react";
import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import type {
	RpcLiveFrame,
	RpcLiveMuteResult,
	RpcLiveStartResult,
	SettingsSchemaResult,
} from "../../../shared/rpc-types";
import { hydrateSession, hydrateTabSession } from "../../hooks/use-rpc-events";
import { describeError } from "../../lib/errors";
import { useLang, useT } from "../../lib/i18n";
import { INITIAL_LIVE_STATE, type LiveViewState, reduceLiveFrame } from "../../lib/live-state";
import { acceptsActiveTabEvents } from "../../lib/tab-routing";
import { useSessionStore } from "../../stores/session";
import { useRuntimeTabId, useTabCommand } from "../../stores/session-runtime-context";
import { toast } from "../../stores/toast";
import { useUiStore } from "../../stores/ui";
import { Button, Modal, Spinner } from "../common";
import { schemaOptionText } from "../settings/schema-localization";

const GROK_VOICE_MODEL = "xai/grok-voice-3.0";
/** Voices supported by `xai/grok-voice-3.0` (matches Core `GROK_VOICES`; `"eve"` is the default). */
const GROK_VOICE_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
	"eve",
	"altair",
	"ara",
	"atlas",
	"aurora",
	"carina",
	"castor",
	"celeste",
	"cosmo",
	"helios",
	"helix",
	"iris",
	"kepler",
	"leo",
	"liora",
	"lumen",
	"luna",
	"lux",
	"naksh",
	"orion",
	"perseus",
	"rex",
	"rigel",
	"sal",
	"sirius",
	"ursa",
	"zagan",
	"zenith",
].map(id => ({ value: id, label: `${id[0].toUpperCase()}${id.slice(1)}` }));

type LiveAction =
	{ kind: "frame"; frame: RpcLiveFrame } | { kind: "reset" } | { kind: "patch"; patch: Partial<LiveViewState> };

function liveReducer(state: LiveViewState, action: LiveAction): LiveViewState {
	if (action.kind === "reset") return INITIAL_LIVE_STATE;
	if (action.kind === "patch") return { ...state, ...action.patch };
	return reduceLiveFrame(state, action.frame);
}

export function LiveVoiceDialog() {
	const open = useUiStore(state => state.liveOpen);
	if (!open) return null;
	return <LiveVoiceDialogBody />;
}

function LiveVoiceDialogBody() {
	const t = useT();
	const { lang: language } = useLang();
	const command = useTabCommand();
	const tabId = useRuntimeTabId();
	const generation = useRef(0);
	const audioGenRef = useRef(0);
	const savedVoiceRef = useRef("");
	const activeRef = useRef(false);
	const stoppingRef = useRef(false);
	const transcriptEnd = useRef<HTMLDivElement>(null);
	const open = true;
	const closeStore = useUiStore(state => state.closeLive);
	const [state, dispatch] = useReducer(liveReducer, INITIAL_LIVE_STATE);
	const [busy, setBusy] = useState(false);
	const [stopping, setStopping] = useState(false);
	const [loadingAudio, setLoadingAudio] = useState(false);
	activeRef.current = state.active;
	const [liveModel, setLiveModel] = useState("");
	const [liveModels, setLiveModels] = useState<Array<{ value: string; label: string; description?: string }>>([]);
	const [customEndpoint, setCustomEndpoint] = useState(false);
	const [codexOnly, setCodexOnly] = useState(false);
	const [voice, setVoice] = useState("");
	const [voices, setVoices] = useState<Array<{ value: string; label: string }>>([]);
	const [inputDevice, setInputDevice] = useState("");
	const [inputDevices, setInputDevices] = useState<Array<{ value: string; label: string }>>([]);
	const [outputDevice, setOutputDevice] = useState("");
	const [outputDevices, setOutputDevices] = useState<Array<{ value: string; label: string }>>([]);
	const [echoCancellation, setEchoCancellation] = useState(true);
	const [noiseSuppression, setNoiseSuppression] = useState(true);
	const [autoGain, setAutoGain] = useState(true);
	const [savingAudio, setSavingAudio] = useState(false);
	useEffect(() => {
		if (!open) return;
		let active = true;
		setLoadingAudio(true);
		setLiveModel("");
		setLiveModels([]);
		setCustomEndpoint(false);
		setCodexOnly(false);
		setVoice("");
		savedVoiceRef.current = "";
		setVoices([]);
		setInputDevice("");
		setInputDevices([]);
		setOutputDevice("");
		setOutputDevices([]);
		setEchoCancellation(true);
		setNoiseSuppression(true);
		setAutoGain(true);
		setSavingAudio(false);
		void command({ type: "get_settings_schema" })
			.then(result => {
				if (!active || !result.success) return;
				const entries = (result.data as SettingsSchemaResult).entries;
				const byPath = new Map(entries.map(entry => [entry.path, entry]));
				const setting = byPath.get("live.voice");
				const custom = Boolean(byPath.get("live.endpoint")?.value);
				const isCodexOnly = byPath.get("live.provider")?.value === "codex";
				const modelSetting = byPath.get("live.model");
				setCustomEndpoint(custom);
				setCodexOnly(isCodexOnly);
				setLiveModels(custom || isCodexOnly ? [] : (modelSetting?.options ?? []));
				setLiveModel(typeof modelSetting?.value === "string" ? modelSetting.value : "");
				setVoices(custom ? [] : (setting?.options ?? []));
				const loadedVoice = typeof setting?.value === "string" ? setting.value : "";
				savedVoiceRef.current = loadedVoice;
				setVoice(loadedVoice);
				const inputEntry = byPath.get("live.inputDevice");
				setInputDevices(inputEntry?.options ?? []);
				setInputDevice(typeof inputEntry?.value === "string" ? inputEntry.value : "");
				const outputEntry = byPath.get("live.outputDevice");
				setOutputDevices(outputEntry?.options ?? []);
				setOutputDevice(typeof outputEntry?.value === "string" ? outputEntry.value : "");
				const echoEntry = byPath.get("live.echoCancellation");
				if (typeof echoEntry?.value === "boolean") setEchoCancellation(echoEntry.value);
				const noiseEntry = byPath.get("live.noiseSuppression");
				if (typeof noiseEntry?.value === "boolean") setNoiseSuppression(noiseEntry.value);
				const agcEntry = byPath.get("live.autoGain");
				if (typeof agcEntry?.value === "boolean") setAutoGain(agcEntry.value);
			})
			.catch(() => {})
			.finally(() => {
				if (active) setLoadingAudio(false);
			});
		return () => {
			active = false;
			audioGenRef.current += 1;
		};
	}, [command]);

	const updateAudioSetting = useCallback(
		async (path: string, value: string | boolean | undefined, revert: () => void) => {
			const audioGen = audioGenRef.current;
			setSavingAudio(true);
			try {
				const res = await command({ type: "set_setting", path, value });
				if (audioGen !== audioGenRef.current) return;
				if (!res.success) {
					revert();
					toast({ variant: "error", message: res.error });
				} else if (path === "live.voice") {
					savedVoiceRef.current = typeof value === "string" ? value : "";
				}
			} catch (cause) {
				if (audioGen !== audioGenRef.current) return;
				revert();
				toast({ variant: "error", message: describeError(cause) });
			} finally {
				if (audioGen === audioGenRef.current) setSavingAudio(false);
			}
		},
		[command],
	);

	const updateLiveModel = useCallback(
		async (nextModel: string) => {
			const audioGen = audioGenRef.current;
			const prevModel = liveModel;
			const prevVoice = voice;
			const nextVoices =
				!customEndpoint && !codexOnly && nextModel === GROK_VOICE_MODEL ? GROK_VOICE_OPTIONS : voices;
			const shouldClearVoice =
				prevVoice.trim().length > 0 &&
				nextVoices.length > 0 &&
				!nextVoices.some(option => option.value.toLowerCase() === prevVoice.trim().toLowerCase());
			setLiveModel(nextModel);
			if (shouldClearVoice) setVoice("");
			setSavingAudio(true);
			let modelSaved = false;
			try {
				const modelRes = await command({ type: "set_setting", path: "live.model", value: nextModel });
				if (audioGen !== audioGenRef.current) return;
				if (!modelRes.success) {
					setLiveModel(prevModel);
					if (shouldClearVoice) setVoice(prevVoice);
					toast({ variant: "error", message: modelRes.error });
					return;
				}
				modelSaved = true;
				if (shouldClearVoice) {
					const voiceRes = await command({ type: "set_setting", path: "live.voice", value: "" });
					if (audioGen !== audioGenRef.current) return;
					if (!voiceRes.success) {
						setVoice(prevVoice);
						toast({ variant: "error", message: voiceRes.error });
					} else {
						savedVoiceRef.current = "";
					}
				}
			} catch (cause) {
				if (audioGen !== audioGenRef.current) return;
				if (!modelSaved) setLiveModel(prevModel);
				if (shouldClearVoice) setVoice(prevVoice);
				toast({ variant: "error", message: describeError(cause) });
			} finally {
				if (audioGen === audioGenRef.current) setSavingAudio(false);
			}
		},
		[command, customEndpoint, codexOnly, liveModel, voice, voices],
	);

	useEffect(() => {
		if (!open) return;
		let cancelled = false;
		generation.current++;
		stoppingRef.current = false;
		setBusy(false);
		setStopping(false);
		dispatch({ kind: "reset" });
		const unsubscribe = window.omp.events.onLiveFrame(frame => {
			if (!cancelled && acceptsActiveTabEvents()) {
				dispatch({ kind: "frame", frame });
				if (frame.type === "live_end") {
					activeRef.current = false;
					void (tabId ? hydrateTabSession(tabId) : hydrateSession()).catch(() => {});
				}
			}
		});
		return () => {
			cancelled = true;
			generation.current++;
			unsubscribe();
			// If the dialog closes externally or unmounts while a call is still active,
			// stop the live session so audio capture does not leak open.
			if (activeRef.current && !stoppingRef.current) {
				activeRef.current = false;
				void command({ type: "live_stop" }).catch(() => {});
			}
		};
	}, [tabId, command]);

	const lastEntry = state.transcript.at(-1);
	useEffect(() => {
		if (lastEntry) transcriptEnd.current?.scrollIntoView?.({ block: "end" });
	}, [lastEntry]);

	const run = useCallback(
		async (type: "live_start" | "live_stop" | "live_mute", payload: { muted?: boolean; voice?: string } = {}) => {
			const version = generation.current;
			setBusy(true);
			if (type === "live_start") dispatch({ kind: "patch", patch: { ...INITIAL_LIVE_STATE, active: true } });
			try {
				const response = await command({ type, ...payload }, type === "live_start" ? 60_000 : 15_000);
				if (!response.success) throw new Error(response.error);
				if (version !== generation.current) return true;
				if (type === "live_start") {
					dispatch({ kind: "patch", patch: { voice: (response.data as RpcLiveStartResult).voice } });
				} else if (type === "live_mute") {
					dispatch({ kind: "patch", patch: { muted: (response.data as RpcLiveMuteResult).muted } });
				}
				return true;
			} catch (cause) {
				// A start superseded by End call (or by closing) reports its cancellation here; stay quiet.
				if (version !== generation.current) return false;
				const message = describeError(cause);
				dispatch({
					kind: "patch",
					patch: type === "live_start" ? { active: false, phase: "error", error: message } : { error: message },
				});
				toast({ variant: "error", message });
				return false;
			} finally {
				if (version === generation.current) setBusy(false);
			}
		},
		[command],
	);

	const sidecarStatus = useSessionStore(s => s.status);
	const sidecarDown = sidecarStatus === "error" || sidecarStatus === "exited" || sidecarStatus === "restarting";
	const stopFailedRef = useRef(false);
	useEffect(() => {
		if (!open) stopFailedRef.current = false;
	}, []);
	useEffect(() => {
		if (sidecarDown && activeRef.current) {
			activeRef.current = false;
			stopFailedRef.current = false;
			dispatch({ kind: "patch", patch: { active: false } });
		}
	}, [sidecarDown]);

	const close = useCallback(async () => {
		if (stoppingRef.current || (busy && !state.active)) return;
		if (state.active) {
			// If the sidecar already went down or a previous live_stop attempt failed,
			// force-clear active and close so the user is never trapped in the modal.
			if (sidecarDown || stopFailedRef.current) {
				activeRef.current = false;
				stopFailedRef.current = false;
				dispatch({ kind: "patch", patch: { active: false } });
				closeStore();
				return;
			}
			// Supersede an in-flight live_start: live_stop cancels the connect.
			stoppingRef.current = true;
			setStopping(true);
			const nextVersion = ++generation.current;
			try {
				if (!(await run("live_stop"))) {
					if (nextVersion === generation.current) stopFailedRef.current = true;
					return;
				}
				if (nextVersion !== generation.current) return;
				activeRef.current = false;
				stopFailedRef.current = false;
			} finally {
				if (nextVersion === generation.current) {
					stoppingRef.current = false;
					setStopping(false);
				}
			}
		}
		closeStore();
	}, [busy, closeStore, run, sidecarDown, state.active]);

	const connecting = busy && state.phase === "connecting";
	const audioDisabled = busy || savingAudio || loadingAudio;
	const phaseLabel = !state.active && !busy && !state.error ? t("live.ready") : t(`live.phase.${state.phase}`);
	const selectedModelOption = liveModels.find(option => option.value === liveModel);
	const activeVoices = !customEndpoint && !codexOnly && liveModel === GROK_VOICE_MODEL ? GROK_VOICE_OPTIONS : voices;
	const deviceOptionLabel = (option: { value: string; label: string }) =>
		option.value === "" ? schemaOptionText(language, option.label || "System default") : option.label;
	const systemDefaultLabel = schemaOptionText(language, "System default");
	return (
		<Modal onClose={() => void close()} open={open} size="md" title={t("live.title")}>
			<div className="space-y-4">
				<div className="flex items-center justify-center gap-2 py-2 text-omp-md font-medium text-(--omp-text)">
					{connecting ? <Spinner size="sm" /> : null}
					<span>{phaseLabel}</span>
					{state.active ? (
						<span className="text-omp-xs font-normal text-(--omp-dim)">
							· {t("live.voice", { voice: state.voice || t("live.accountVoice") })}
						</span>
					) : null}
				</div>
				<div className="space-y-3 rounded-lg border border-(--omp-border-muted) bg-transparent p-4">
					<Level label={t("live.input")} value={state.inputLevel} />
					<Level label={t("live.output")} value={state.outputLevel} />
				</div>
				<div
					role="log"
					aria-live="polite"
					className="max-h-56 min-h-24 space-y-2 overflow-y-auto rounded-lg border border-(--omp-border-muted) bg-transparent p-3 text-omp-md"
				>
					{state.transcript.length > 0 ? (
						state.transcript.map(entry => (
							<div key={`${entry.role}:${entry.turn}`}>
								<div className="mb-0.5 text-omp-xs font-semibold text-(--omp-dim)">
									{entry.role === "user" ? t("live.you") : t("live.assistant")}
								</div>
								<div
									className={`whitespace-pre-wrap ${entry.final ? "text-(--omp-text)" : "text-(--omp-dim)"}`}
								>
									{entry.text}
								</div>
							</div>
						))
					) : (
						<div className="text-(--omp-dim)">{t("live.waiting")}</div>
					)}
					<div ref={transcriptEnd} />
				</div>
				{!state.active && (
					<div className="space-y-2.5 rounded-lg border border-(--omp-border-muted) bg-transparent p-3 text-omp-xs">
						{liveModels.length > 0 && (
							<label className="flex flex-col gap-1 text-(--omp-dim)">
								<span>{t("live.model")}</span>
								<select
									className="h-7 rounded-md border border-(--omp-border-muted) bg-(--omp-input-bg) px-2 text-omp-xs text-(--omp-text)"
									disabled={audioDisabled}
									value={liveModel}
									onChange={event => {
										void updateLiveModel(event.target.value);
									}}
								>
									{liveModel && !liveModels.some(option => option.value === liveModel) && (
										<option value={liveModel}>{liveModel}</option>
									)}
									{liveModels.map(option => (
										<option key={option.value} value={option.value}>
											{schemaOptionText(language, option.label)}
										</option>
									))}
								</select>
								{selectedModelOption?.description && (
									<span className="text-omp-xxs text-(--omp-dim)">
										{schemaOptionText(language, selectedModelOption.description)}
									</span>
								)}
							</label>
						)}
						<div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
							<label className="flex flex-col gap-1 text-(--omp-dim)">
								<span>{t("speech.voiceLabel")}</span>
								{activeVoices.length ? (
									<select
										className="h-7 rounded-md border border-(--omp-border-muted) bg-(--omp-input-bg) px-2 text-omp-xs text-(--omp-text)"
										disabled={audioDisabled}
										value={voice}
										onChange={event => {
											const next = event.target.value;
											const prev = voice;
											setVoice(next);
											void updateAudioSetting("live.voice", next, () => setVoice(prev));
										}}
									>
										<option value="">{t("live.accountVoice")}</option>
										{voice && !activeVoices.some(option => option.value === voice) && (
											<option value={voice}>{voice}</option>
										)}
										{activeVoices.map(option => (
											<option key={option.value} value={option.value}>
												{schemaOptionText(language, option.label)}
											</option>
										))}
									</select>
								) : (
									<input
										className="h-7 rounded-md border border-(--omp-border-muted) bg-(--omp-input-bg) px-2 text-omp-xs text-(--omp-text)"
										disabled={audioDisabled}
										value={voice}
										onChange={event => setVoice(event.target.value)}
										onBlur={() => {
											const trimmed = voice.trim();
											if (trimmed === savedVoiceRef.current) return;
											const prev = savedVoiceRef.current;
											setVoice(trimmed);
											void updateAudioSetting("live.voice", trimmed, () => setVoice(prev));
										}}
										placeholder={t("live.accountVoice")}
									/>
								)}
							</label>
							<label className="flex flex-col gap-1 text-(--omp-dim)">
								<span>{t("live.inputDevice")}</span>
								<select
									className="h-7 rounded-md border border-(--omp-border-muted) bg-(--omp-input-bg) px-2 text-omp-xs text-(--omp-text)"
									disabled={audioDisabled}
									value={inputDevice}
									onChange={event => {
										const next = event.target.value;
										const prev = inputDevice;
										setInputDevice(next);
										void updateAudioSetting("live.inputDevice", next || undefined, () =>
											setInputDevice(prev),
										);
									}}
								>
									{!inputDevices.some(option => option.value === "") && (
										<option value="">{systemDefaultLabel}</option>
									)}
									{inputDevice && !inputDevices.some(option => option.value === inputDevice) && (
										<option value={inputDevice}>{inputDevice}</option>
									)}
									{inputDevices.map(option => (
										<option key={option.value} value={option.value}>
											{deviceOptionLabel(option)}
										</option>
									))}
								</select>
							</label>
							<label className="flex flex-col gap-1 text-(--omp-dim)">
								<span>{t("live.outputDevice")}</span>
								<select
									className="h-7 rounded-md border border-(--omp-border-muted) bg-(--omp-input-bg) px-2 text-omp-xs text-(--omp-text)"
									disabled={audioDisabled}
									value={outputDevice}
									onChange={event => {
										const next = event.target.value;
										const prev = outputDevice;
										setOutputDevice(next);
										void updateAudioSetting("live.outputDevice", next || undefined, () =>
											setOutputDevice(prev),
										);
									}}
								>
									{!outputDevices.some(option => option.value === "") && (
										<option value="">{systemDefaultLabel}</option>
									)}
									{outputDevice && !outputDevices.some(option => option.value === outputDevice) && (
										<option value={outputDevice}>{outputDevice}</option>
									)}
									{outputDevices.map(option => (
										<option key={option.value} value={option.value}>
											{deviceOptionLabel(option)}
										</option>
									))}
								</select>
							</label>
						</div>
						<div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 pt-0.5 text-(--omp-text-secondary)">
							<label
								className={`inline-flex items-center gap-1.5 ${audioDisabled ? "cursor-not-allowed opacity-60" : "cursor-pointer"}`}
							>
								<input
									type="checkbox"
									checked={echoCancellation}
									disabled={audioDisabled}
									onChange={event => {
										const next = event.target.checked;
										setEchoCancellation(next);
										void updateAudioSetting("live.echoCancellation", next, () => setEchoCancellation(!next));
									}}
								/>
								<span>{t("live.echoCancellation")}</span>
							</label>
							<label
								className={`inline-flex items-center gap-1.5 ${audioDisabled ? "cursor-not-allowed opacity-60" : "cursor-pointer"}`}
							>
								<input
									type="checkbox"
									checked={noiseSuppression}
									disabled={audioDisabled}
									onChange={event => {
										const next = event.target.checked;
										setNoiseSuppression(next);
										void updateAudioSetting("live.noiseSuppression", next, () => setNoiseSuppression(!next));
									}}
								/>
								<span>{t("live.noiseSuppression")}</span>
							</label>
							<label
								className={`inline-flex items-center gap-1.5 ${audioDisabled ? "cursor-not-allowed opacity-60" : "cursor-pointer"}`}
							>
								<input
									type="checkbox"
									checked={autoGain}
									disabled={audioDisabled}
									onChange={event => {
										const next = event.target.checked;
										setAutoGain(next);
										void updateAudioSetting("live.autoGain", next, () => setAutoGain(!next));
									}}
								/>
								<span>{t("live.autoGain")}</span>
							</label>
						</div>
					</div>
				)}
				{state.error ? <div className="text-omp-md text-(--omp-error)">{state.error}</div> : null}
				<div className="flex flex-wrap items-center justify-end gap-2">
					{!state.active && (
						<Button
							disabled={busy || savingAudio || loadingAudio}
							loading={busy}
							onClick={() => {
								const trimmedVoice = voice.trim();
								void run("live_start", trimmedVoice ? { voice: trimmedVoice } : {});
							}}
							variant="primary"
						>
							{t("live.start")}
						</Button>
					)}
					{state.active && (
						<Button
							disabled={busy || stopping}
							onClick={() => void run("live_mute", { muted: !state.muted })}
							variant="secondary"
						>
							{state.muted ? <Mic size={14} /> : <MicOff size={14} />}
							{state.muted ? t("live.unmute") : t("live.mute")}
						</Button>
					)}
					<Button
						disabled={stopping || (busy && !state.active)}
						loading={stopping}
						onClick={() => void close()}
						variant="danger"
					>
						<PhoneOff size={14} /> {state.active ? t("live.end") : t("common.close")}
					</Button>
				</div>
			</div>
		</Modal>
	);
}

function Level({ label, value }: { label: string; value: number }) {
	const percent = Number.isFinite(value) ? Math.max(0, Math.min(100, Math.round(value * 100))) : 0;
	return (
		<div className="grid grid-cols-[5rem_1fr_2.5rem] items-center gap-2 text-omp-xs">
			<span className="text-(--omp-dim)">{label}</span>
			<div
				role="progressbar"
				aria-label={label}
				aria-valuemin={0}
				aria-valuemax={100}
				aria-valuenow={percent}
				className="h-2 overflow-hidden rounded-full bg-(--omp-bg-primary)" // surface-ok: level meter track
			>
				<div className="h-full bg-(--omp-accent) transition-[width] duration-75" style={{ width: `${percent}%` }} />
			</div>
			<span className="text-right tabular-nums text-(--omp-dim)">{percent}%</span>
		</div>
	);
}
