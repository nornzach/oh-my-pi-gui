import { readFile } from "node:fs/promises";

export interface SidecarSource {
	repo: string;
	commit: string;
}

/**
 * Extract the `## [X.Y.Z]` section from CHANGELOG.md and format GitHub Release
 * notes that always record the pinned Core repository and full commit SHA.
 */
export function buildReleaseNotes(
	version: string,
	changelog: string,
	sidecarSource: SidecarSource,
	repoSlug = "nornzach/oh-my-pi-gui",
): string {
	const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const headingRe = new RegExp(`^## \\[${escaped}\\](?:\\s*-\\s*[^\\n]+)?\\s*$`, "m");
	const match = headingRe.exec(changelog);

	let body = "";
	if (match) {
		const start = match.index + match[0].length;
		const rest = changelog.slice(start);
		const nextHeading = /\n## \[/.exec(rest);
		body = (nextHeading ? rest.slice(0, nextHeading.index) : rest).trim();
	}

	const corePin = `${sidecarSource.repo}@${sidecarSource.commit}`;
	const lines: string[] = [`## What's New in v${version}`, ""];
	if (body) {
		lines.push(body);
		if (!body.includes(sidecarSource.commit)) {
			lines.push(
				"",
				`**Bundled OMP Core:** [\`${corePin}\`](https://github.com/${sidecarSource.repo}/commit/${sidecarSource.commit})`,
			);
		}
	} else {
		lines.push(
			`Release \`v${version}\`.`,
			"",
			`- **Bundled OMP Core:** [\`${corePin}\`](https://github.com/${sidecarSource.repo}/commit/${sidecarSource.commit})`,
			`- **Changelog:** [CHANGELOG.md](https://github.com/${repoSlug}/blob/v${version}/CHANGELOG.md)`,
		);
	}
	return `${lines.join("\n").trimEnd()}\n`;
}

if (import.meta.main) {
	const [version, changelogPath, sidecarSourcePath, outputPath, repoSlug] = process.argv.slice(2);
	if (!version || !changelogPath || !sidecarSourcePath || !outputPath) {
		throw new Error(
			"Usage: bun scripts/extract-release-notes.ts <version> <changelog> <sidecar-source.json> <output> [repoSlug]",
		);
	}
	const [changelog, sidecarRaw] = await Promise.all([
		readFile(changelogPath, "utf8"),
		readFile(sidecarSourcePath, "utf8"),
	]);
	const sidecarSource = JSON.parse(sidecarRaw) as SidecarSource;
	const notes = buildReleaseNotes(version, changelog, sidecarSource, repoSlug);
	await Bun.write(outputPath, notes);
}
