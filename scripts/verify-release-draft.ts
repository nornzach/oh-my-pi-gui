import { readFile } from "node:fs/promises";
import { join } from "node:path";

export interface ReleaseAssetInfo {
	name: string;
	size: number;
}

interface UpdateFeedFile {
	url: string;
	size: number;
	sha512: string;
}

interface UpdateFeed {
	version: string;
	files: UpdateFeedFile[];
	path: string;
	sha512: string;
}

const SHA512_BASE64_RE = /^[A-Za-z0-9+/]{86}==$/;

export function expectedReleaseAssets(version: string): string[] {
	return [
		// macOS (9)
		`omp-${version}-arm64.dmg`,
		`omp-${version}-arm64.dmg.blockmap`,
		`omp-${version}-arm64-mac.zip`,
		`omp-${version}-arm64-mac.zip.blockmap`,
		`omp-${version}.dmg`,
		`omp-${version}.dmg.blockmap`,
		`omp-${version}-mac.zip`,
		`omp-${version}-mac.zip.blockmap`,
		"latest-mac.yml",
		// Windows (4)
		`omp-${version}-setup.exe`,
		`omp-${version}-setup.exe.blockmap`,
		`omp-${version}-portable.exe`,
		"latest.yml",
		// Linux (4)
		`omp-${version}.AppImage`,
		`omp_${version}_amd64.deb`,
		`omp-${version}-x86_64.rpm`,
		"latest-linux.yml",
	];
}

function validateFeed(
	feedName: string,
	version: string,
	feed: UpdateFeed,
	expectedUrls: readonly string[],
	primaryUrl: string,
	assetsByName: ReadonlyMap<string, ReleaseAssetInfo>,
): string[] {
	const errors: string[] = [];
	if (!feed || typeof feed !== "object") {
		return [`${feedName}: failed to parse YAML`];
	}
	if (String(feed.version) !== version) {
		errors.push(`${feedName}: version "${feed.version}" !== "${version}"`);
	}
	if (!Array.isArray(feed.files)) {
		errors.push(`${feedName}: missing files list`);
		return errors;
	}

	const seen = new Map<string, UpdateFeedFile>();
	for (const entry of feed.files) {
		if (!entry?.url) {
			errors.push(`${feedName}: entry missing url`);
			continue;
		}
		if (seen.has(entry.url)) {
			errors.push(`${feedName}: duplicate file entry "${entry.url}"`);
		}
		seen.set(entry.url, entry);

		const asset = assetsByName.get(entry.url);
		if (!asset) {
			errors.push(`${feedName}: references missing release asset "${entry.url}"`);
		} else if (entry.size !== asset.size) {
			errors.push(`${feedName}: size mismatch for "${entry.url}" (feed=${entry.size}, asset=${asset.size})`);
		}
		if (typeof entry.sha512 !== "string" || !SHA512_BASE64_RE.test(entry.sha512)) {
			errors.push(`${feedName}: invalid sha512 for "${entry.url}"`);
		}
	}

	for (const url of expectedUrls) {
		if (!seen.has(url)) {
			errors.push(`${feedName}: missing expected file "${url}"`);
		}
	}

	if (feed.path !== primaryUrl) {
		errors.push(`${feedName}: primary path "${feed.path}" !== "${primaryUrl}"`);
	}
	const primary = seen.get(primaryUrl);
	if (primary && feed.sha512 !== primary.sha512) {
		errors.push(`${feedName}: primary sha512 does not match "${primaryUrl}"`);
	}
	return errors;
}

export function verifyReleaseDraft(
	version: string,
	assets: readonly ReleaseAssetInfo[],
	feeds: {
		mac: UpdateFeed;
		win: UpdateFeed;
		linux: UpdateFeed;
	},
): { ok: boolean; errors: string[] } {
	const errors: string[] = [];
	const assetsByName = new Map<string, ReleaseAssetInfo>();
	for (const asset of assets) {
		assetsByName.set(asset.name, asset);
	}

	for (const name of expectedReleaseAssets(version)) {
		const asset = assetsByName.get(name);
		if (!asset) {
			errors.push(`Missing release asset: ${name}`);
		} else if (!Number.isFinite(asset.size) || asset.size <= 0) {
			errors.push(`Empty release asset: ${name} (size=${asset.size})`);
		}
	}

	errors.push(
		...validateFeed(
			"latest-mac.yml",
			version,
			feeds.mac,
			[`omp-${version}-arm64-mac.zip`, `omp-${version}-arm64.dmg`, `omp-${version}-mac.zip`, `omp-${version}.dmg`],
			`omp-${version}-arm64-mac.zip`,
			assetsByName,
		),
	);
	errors.push(
		...validateFeed(
			"latest.yml",
			version,
			feeds.win,
			[`omp-${version}-setup.exe`],
			`omp-${version}-setup.exe`,
			assetsByName,
		),
	);
	errors.push(
		...validateFeed(
			"latest-linux.yml",
			version,
			feeds.linux,
			[`omp-${version}.AppImage`, `omp_${version}_amd64.deb`, `omp-${version}-x86_64.rpm`],
			`omp-${version}.AppImage`,
			assetsByName,
		),
	);

	return { ok: errors.length === 0, errors };
}

if (import.meta.main) {
	const [version, assetsJsonPath, feedsDir] = process.argv.slice(2);
	if (!version || !assetsJsonPath || !feedsDir) {
		throw new Error("Usage: bun scripts/verify-release-draft.ts <version> <assets.json> <feeds-dir>");
	}
	const [assetsRaw, macRaw, winRaw, linuxRaw] = await Promise.all([
		readFile(assetsJsonPath, "utf8"),
		readFile(join(feedsDir, "latest-mac.yml"), "utf8"),
		readFile(join(feedsDir, "latest.yml"), "utf8"),
		readFile(join(feedsDir, "latest-linux.yml"), "utf8"),
	]);
	const assets = JSON.parse(assetsRaw) as ReleaseAssetInfo[];
	const result = verifyReleaseDraft(version, assets, {
		mac: Bun.YAML.parse(macRaw) as UpdateFeed,
		win: Bun.YAML.parse(winRaw) as UpdateFeed,
		linux: Bun.YAML.parse(linuxRaw) as UpdateFeed,
	});
	if (!result.ok) {
		for (const err of result.errors) console.error(`ERROR: ${err}`);
		process.exit(1);
	}
	console.log(`Verified v${version}: ${expectedReleaseAssets(version).length} release assets and 3 updater feeds OK.`);
}
