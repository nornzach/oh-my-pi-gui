export type { Animator, AnimatorInput, AnimatorStep } from "./animator";
export { createAnimator } from "./animator";
export { examples, getExample } from "./examples";
export type { FollowState } from "./follow";
export { followGaze, followStep, pointerGaze, REST } from "./follow";
export type { AvatarMark, MarkContext, MarkPart, PoseMark } from "./marks";
export type { MoodState } from "./mood";
export { MOOD_MS, moodProgress, settleMood } from "./mood";
export type { AvatarStateDefinition, EyeLook, Pose, PoseInput, StateContext } from "./motion";
export {
	BASE_PITCH,
	BASE_YAW,
	blendPoses,
	computePose,
	DONE_CYCLE_S,
	DONE_TURN_S,
	isMood,
	isState,
	MOODS,
	resolveLook,
	STATES,
	stateDefinition,
} from "./motion";
export type { AvatarFrame, EyeMark, FramePath, FrameShape, Matrix, SceneFrame, SurfaceEye } from "./render";
export {
	avatarFrame,
	DEFAULT_COLOR,
	DEFAULT_DEPTH,
	DEFAULT_EYE_COLOR,
	renderAvatarScene,
	renderAvatarSvg,
	sceneFrame,
} from "./render";
export type {
	AvatarDefinition,
	AvatarEyes,
	AvatarMood,
	AvatarMotion,
	AvatarMotionBlend,
	AvatarState,
	RenderOptions,
	ValidationResult,
} from "./types";
export { validateAvatar } from "./validate";
