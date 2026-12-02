import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";

const MEMORY_CAP = 8_000;
const SECRET_PATTERN = /(sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,}|Bearer\s+[A-Za-z0-9._-]{16,})/gi;

function sanitizeEntry(text: string): string {
	return text
		.replace(/\s+/g, " ")
		.trim()
		.replace(SECRET_PATTERN, match => `[redacted ${match.length} chars]`)
		.slice(0, 300);
}

export class BotMemoryStore {
	readonly #root: string;

	constructor(root: string) {
		this.#root = root;
	}

	#filePath(scope: "bot" | "group", scopeId: string): string {
		const safeId = scopeId.replace(/[^a-zA-Z0-9_-]/g, "_");
		return path.join(this.#root, scope === "bot" ? "bots" : "groups", safeId, "MEMORY.md");
	}

	async readSummary(scope: "bot" | "group", scopeId: string, maxChars = 4_000): Promise<string> {
		const filePath = this.#filePath(scope, scopeId);
		if (!existsSync(filePath)) return "";
		const text = await fs.readFile(filePath, "utf8").catch(() => "");
		return text.length > maxChars ? text.slice(-maxChars) : text;
	}

	async remember(scope: "bot" | "group", scopeId: string, text: string, by: string): Promise<{ count: number }> {
		const clean = sanitizeEntry(text);
		if (!clean) throw new Error("Memory text cannot be empty.");
		const filePath = this.#filePath(scope, scopeId);
		await fs.mkdir(path.dirname(filePath), { recursive: true });
		const existing = existsSync(filePath) ? await fs.readFile(filePath, "utf8").catch(() => "") : "";
		const lines = existing
			.split(/\r?\n/)
			.map(line => line.trim())
			.filter(Boolean);
		const date = new Date().toISOString().slice(0, 10);
		const entry = `- ${clean} [by: ${by}; added: ${date}]`;
		if (!lines.some(line => line.includes(clean))) lines.push(entry);
		let next = `${lines.join("\n")}\n`;
		while (next.length > MEMORY_CAP && lines.length > 1) {
			lines.shift();
			next = `${lines.join("\n")}\n`;
		}
		await fs.writeFile(filePath, next, { encoding: "utf8", mode: 0o600 });
		return { count: lines.length };
	}

	async recall(scope: "bot" | "group", scopeId: string, query?: string): Promise<string[]> {
		const filePath = this.#filePath(scope, scopeId);
		if (!existsSync(filePath)) return [];
		const content = await fs.readFile(filePath, "utf8").catch(() => "");
		const lines = content
			.split(/\r?\n/)
			.map(line => line.trim())
			.filter(Boolean);
		const q = query?.trim().toLowerCase();
		if (!q) return lines.slice(-20);
		const terms = q.split(/\s+/).filter(Boolean);
		return lines.filter(line => terms.some(term => line.toLowerCase().includes(term))).slice(-20);
	}
}
