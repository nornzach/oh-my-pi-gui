import { examples } from "./engine/examples";
import type { AvatarDefinition } from "./engine/types";

export const AVATAR_COLORS = [
	"#4F7DF3",
	"#7C6CF6",
	"#14B3A5",
	"#22B573",
	"#F07C41",
	"#E85568",
	"#E69B24",
	"#DF5C9B",
	"#9A6B4C",
	"#7A828E",
	"#94A3B8",
] as const;

const GALLERY_PRESETS: AvatarDefinition[] = [
	{
		version: 1,
		id: "squircle",
		name: "Squircle",
		body: {
			path: "M50 13C72 13 87 28 87 50C87 72 72 87 50 87C28 87 13 72 13 50C13 28 28 13 50 13Z",
		},
		eyes: { x: 50, y: 47, spacing: 17, scale: 1.1 },
	},
	{
		version: 1,
		id: "shield",
		name: "Shield",
		body: {
			path: "M50 14C60 18 72 18 82 16Q86 16 86 20L86 46C86 64 72 78 54 86.5Q50 88.5 46 86.5C28 78 14 64 14 46L14 20Q14 16 18 16C28 18 40 18 50 14Z",
		},
		eyes: { x: 50, y: 42, spacing: 17, scale: 1.15 },
	},
	{
		version: 1,
		id: "star",
		name: "Star",
		body: {
			path: "M53.7 17.95L62 31.2Q64.1 34.6 68 35.6L83.1 39.3Q89.9 41 85.4 46.4L75.4 58.3Q72.8 61.4 73.1 65.4L74.2 81Q74.7 88 68.2 85.4L53.7 79.5Q50 78 46.3 79.5L31.8 85.4Q25.3 88 25.8 81L26.9 65.4Q27.2 61.4 24.6 58.3L14.6 46.4Q10.1 41 16.9 39.3L32 35.6Q35.9 34.6 38 31.2L46.3 17.95Q50 12 53.7 17.95Z",
		},
		eyes: { x: 50, y: 52, spacing: 16, scale: 1.1 },
	},
	{
		version: 1,
		id: "cloud",
		name: "Cloud",
		body: {
			path: "M24 76C14 76 9 69 9 61C9 52 15 46 23 45.5C25 33 36 24 49 24C61 24 70 31 73 41C83 41 91 49 91 59C91 69 83 76 74 76Z",
		},
		eyes: { x: 50, y: 54, spacing: 17, scale: 1.15 },
	},
	{
		version: 1,
		id: "rocket",
		name: "Rocket",
		body: {
			path: "M46 10C48 8.5 52 8.5 54 10C64 17 71 29 71 44V69C71 74 68 77 63 77H37C32 77 29 74 29 69V44C29 29 36 17 46 10ZM65 50L70.5 52C79 57 87 68 87 81C87 85.5 84 88 80.5 86.5L65 76ZM35 76L19.5 86.5C16 88 13 85.5 13 81C13 68 21 57 29.5 52L35 50ZM41 74H59C60 82 56 88 50 91C44 88 40 82 41 74Z",
		},
		eyes: { x: 50, y: 46, spacing: 15, scale: 1.05 },
	},
	{
		version: 1,
		id: "brain",
		name: "Brain",
		body: {
			path: "M14 50C10 42 14 32 22 30C24 21 34 17 41 21C46 15 56 15 61 20C68 16 78 20 79 28C87 30 91 39 88 47C92 54 89 64 81 66C80 71 76 74 71 73C67 75 64 74 62 72C61 74 61 76 61.5 78C62 81 59 82.5 57 81.5C55.5 80.5 55 78 54 76C53 74 50 72.5 47 72.5C42 74 38 72 36 70C30 73 20 71 18 64C12 62 10 56 14 50Z",
		},
		eyes: { x: 50, y: 45, spacing: 17, scale: 1.15 },
	},
	{
		version: 1,
		id: "cat",
		name: "Cat",
		body: {
			path: "M50 23C68 23 82 30 82 45C82 58 68 65 50 65C32 65 18 58 18 45C18 30 32 23 50 23ZM24 42C21 32 20 22 22 15C23 11 26 10 29 12C34 16 39 21 44 28L36 42ZM64 42L56 28C61 21 66 16 71 12C74 10 77 11 78 15C80 22 79 32 76 42ZM38 56L62 56C70 56 74 66 74 76C74 83 70 86 63 86L37 86C30 86 26 83 26 76C26 66 30 56 38 56ZM70 72C77 74 81 70 80 64C79 60 81 57 84 58C87 59 88.5 63 88 68C87 77 80 83 70 81Z",
		},
		eyes: { x: 50, y: 43, spacing: 17, scale: 1.1 },
	},
	{
		version: 1,
		id: "ghost",
		name: "Ghost",
		body: {
			path: "M24 50C24 28 35 12 50 12C65 12 76 28 76 50L77 80C77 85 73 88 68 88C63 88 61 84 59 81C57 84 54 88 50 88C46 88 43 84 41 81C39 84 37 88 32 88C27 88 23 85 23 80Z",
		},
		eyes: { x: 50, y: 42, spacing: 16, scale: 1.15 },
	},
];

const CURATED_EXAMPLE_IDS = new Set(["mug", "lightbulb", "sprout", "chat", "controller"]);

export const AVATAR_PRESETS: AvatarDefinition[] = [
	...GALLERY_PRESETS,
	...examples.filter(item => CURATED_EXAMPLE_IDS.has(item.id)),
];

function hashFnv1a(value: string): number {
	let hash = 0x811c9dc5;
	for (let index = 0; index < value.length; index++) {
		hash ^= value.charCodeAt(index);
		hash = Math.imul(hash, 0x01000193);
	}
	return hash >>> 0;
}

export function defaultAvatarForId(id: string): { shape: string; color: string } {
	const hash = hashFnv1a(id || "bot");
	const shape = AVATAR_PRESETS[hash % AVATAR_PRESETS.length]?.id ?? "shield";
	const color = AVATAR_COLORS[(hash >>> 8) % (AVATAR_COLORS.length - 1)] ?? "#1f7cf2";
	return { shape, color };
}

export function resolveAvatarDefinition(shape?: string | null): AvatarDefinition {
	if (shape) {
		const found = AVATAR_PRESETS.find(item => item.id === shape);
		if (found) return found;
	}
	return AVATAR_PRESETS[0]!;
}
