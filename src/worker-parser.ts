import fs from "node:fs";
import fsp from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";

export interface TurnUsage {
	readonly ts: number;
	readonly provider: string;
	readonly model: string;
	readonly inputCost: number;
	readonly outputCost: number;
	readonly cacheReadCost: number;
	readonly cacheWriteCost: number;
	readonly totalCost: number;
	readonly inputTokens: number;
	readonly outputTokens: number;
	readonly cacheReadTokens: number;
	readonly cacheWriteTokens: number;
	readonly turns: number;
}

export interface FileStamp {
	readonly dbMtimeMs: number;
	readonly dbSize: number;
	readonly walMtimeMs: number;
	readonly walSize: number;
}

function statFile(filePath: string): { mtimeMs: number; size: number } | null {
	try {
		const s = fs.statSync(filePath);
		return { mtimeMs: s.mtimeMs, size: s.size };
	} catch {
		return null;
	}
}

async function statFileAsync(filePath: string): Promise<{ mtimeMs: number; size: number } | null> {
	try {
		const s = await fsp.stat(filePath);
		return { mtimeMs: s.mtimeMs, size: s.size };
	} catch {
		return null;
	}
}

function toFileStamp(
	dbStat: { mtimeMs: number; size: number } | null,
	walStat: { mtimeMs: number; size: number } | null,
): FileStamp | null {
	if (dbStat === null) return null;
	return {
		dbMtimeMs: dbStat.mtimeMs,
		dbSize: dbStat.size,
		walMtimeMs: walStat?.mtimeMs ?? 0,
		walSize: walStat?.size ?? 0,
	};
}

export function readFileStamp(dbPath: string): FileStamp | null {
	const dbStat = statFile(dbPath);
	if (dbStat === null) return null;
	return toFileStamp(dbStat, statFile(`${dbPath}-wal`));
}

export async function readFileStampAsync(dbPath: string): Promise<FileStamp | null> {
	const dbStat = await statFileAsync(dbPath);
	if (dbStat === null) return null;
	return toFileStamp(dbStat, await statFileAsync(`${dbPath}-wal`));
}

export function sameStamp(a: FileStamp, b: FileStamp): boolean {
	return (
		a.dbMtimeMs === b.dbMtimeMs && a.dbSize === b.dbSize && a.walMtimeMs === b.walMtimeMs && a.walSize === b.walSize
	);
}

function safeNumber(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function parseProviderModelKey(key: string): { provider: string; model: string } {
	const slash = key.indexOf("/");
	if (slash <= 0) {
		return { provider: "unknown", model: key || "unknown" };
	}
	return {
		provider: key.slice(0, slash).trim().toLowerCase() || "unknown",
		model: key.slice(slash + 1).trim() || "unknown",
	};
}

interface RawUsageBlock {
	input?: unknown;
	output?: unknown;
	cacheRead?: unknown;
	cacheWrite?: unknown;
	cost?: {
		input?: unknown;
		output?: unknown;
		cacheRead?: unknown;
		cacheWrite?: unknown;
		total?: unknown;
	};
}

interface UsageAccumulator {
	inputCost: number;
	outputCost: number;
	cacheReadCost: number;
	cacheWriteCost: number;
	totalCost: number;
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
}

function extractUsageNumbers(usage: RawUsageBlock): UsageAccumulator {
	const cost = usage.cost ?? {};
	return {
		inputCost: safeNumber(cost.input),
		outputCost: safeNumber(cost.output),
		cacheReadCost: safeNumber(cost.cacheRead),
		cacheWriteCost: safeNumber(cost.cacheWrite),
		totalCost: safeNumber(cost.total),
		inputTokens: safeNumber(usage.input),
		outputTokens: safeNumber(usage.output),
		cacheReadTokens: safeNumber(usage.cacheRead),
		cacheWriteTokens: safeNumber(usage.cacheWrite),
	};
}

/**
 * Parses a single worker SQLite database (read-only) into lightweight per-turn usage records.
 * Reads timestamped `pi.assistant` entries and reconciles any positive delta against `pi.usage`
 * documents (e.g. prompt cache warming or tool usage that did not emit an assistant entry).
 */
export function parseWorkerDatabase(dbPath: string, fallbackTs: number): readonly TurnUsage[] {
	const turns: TurnUsage[] = [];
	const entryCostByKey = new Map<string, number>();
	let latestTs = 0;

	let db: DatabaseSync | undefined;
	try {
		db = new DatabaseSync(dbPath, { readOnly: true });

		// 1. Read timestamped assistant entries.
		try {
			const rows = db.prepare(`SELECT record FROM "pi.harness.durable:entries"`).all() as Array<{
				record: string;
			}>;
			for (const row of rows) {
				let rec: { kind?: unknown; model?: unknown };
				try {
					rec = JSON.parse(row.record) as { kind?: unknown; model?: unknown };
				} catch {
					continue;
				}
				if (rec.kind !== "pi.assistant" || !Array.isArray(rec.model)) continue;

				for (const item of rec.model) {
					if (!item || typeof item !== "object") continue;
					const msg = item as {
						role?: unknown;
						provider?: unknown;
						model?: unknown;
						timestamp?: unknown;
						usage?: RawUsageBlock;
					};
					if (msg.role !== "assistant" || !msg.usage?.cost) continue;

					const provider = typeof msg.provider === "string" ? msg.provider.trim().toLowerCase() : "unknown";
					const model = typeof msg.model === "string" ? msg.model.trim() : "unknown";
					const ts = typeof msg.timestamp === "number" && msg.timestamp > 0 ? msg.timestamp : fallbackTs;
					const metrics = extractUsageNumbers(msg.usage);

					if (ts > latestTs) latestTs = ts;
					const key = `${provider}/${model}`;
					entryCostByKey.set(key, (entryCostByKey.get(key) ?? 0) + metrics.totalCost);

					turns.push({ ts, provider, model, ...metrics, turns: 1 });
				}
			}
		} catch {
			// Table may not exist yet on brand-new workers.
		}

		// 2. Reconcile against `pi.usage` docs to capture any non-entry spend (e.g. cache warming / tool usage).
		try {
			const usageRows = db
				.prepare(
					`SELECT d.id, r.seq, r.kind, r.content
					 FROM chord_documents d
					 JOIN chord_revisions r ON r.document_id = d.id
					 WHERE d.kind = 'pi.usage' AND r.kind = 'base'
					 ORDER BY d.id, r.seq DESC`,
				)
				.all() as Array<{ id: number; seq: number; kind: string; content: string }>;

			const seenDocIds = new Set<number>();
			const docTotalsByKey = new Map<string, UsageAccumulator>();

			for (const row of usageRows) {
				if (seenDocIds.has(row.id)) continue;
				seenDocIds.add(row.id);

				let parsed: {
					models?: Record<string, unknown>;
					tools?: Record<string, unknown>;
				};
				try {
					parsed = JSON.parse(row.content) as {
						models?: Record<string, unknown>;
						tools?: Record<string, unknown>;
					};
				} catch {
					continue;
				}

				for (const bucket of [parsed.models, parsed.tools]) {
					if (!bucket || typeof bucket !== "object") continue;
					for (const [rawKey, rawVal] of Object.entries(bucket)) {
						if (!rawVal || typeof rawVal !== "object") continue;
						const val = rawVal as RawUsageBlock;
						if (!val.cost) continue;
						const { provider, model } = parseProviderModelKey(rawKey);
						const key = `${provider}/${model}`;
						const delta = extractUsageNumbers(val);
						const prev = docTotalsByKey.get(key);
						if (!prev) {
							docTotalsByKey.set(key, delta);
						} else {
							prev.inputCost += delta.inputCost;
							prev.outputCost += delta.outputCost;
							prev.cacheReadCost += delta.cacheReadCost;
							prev.cacheWriteCost += delta.cacheWriteCost;
							prev.totalCost += delta.totalCost;
							prev.inputTokens += delta.inputTokens;
							prev.outputTokens += delta.outputTokens;
							prev.cacheReadTokens += delta.cacheReadTokens;
							prev.cacheWriteTokens += delta.cacheWriteTokens;
						}
					}
				}
			}

			const deltaTs = latestTs > 0 ? latestTs : fallbackTs;
			for (const [key, docTotals] of docTotalsByKey) {
				const entryTotal = entryCostByKey.get(key) ?? 0;
				const diff = docTotals.totalCost - entryTotal;
				if (diff > 0.0001) {
					const ratio = docTotals.totalCost > 0 ? diff / docTotals.totalCost : 0;
					const { provider, model } = parseProviderModelKey(key);
					turns.push({
						ts: deltaTs,
						provider,
						model,
						inputCost: docTotals.inputCost * ratio,
						outputCost: docTotals.outputCost * ratio,
						cacheReadCost: docTotals.cacheReadCost * ratio,
						cacheWriteCost: docTotals.cacheWriteCost * ratio,
						totalCost: diff,
						inputTokens: Math.round(docTotals.inputTokens * ratio),
						outputTokens: Math.round(docTotals.outputTokens * ratio),
						cacheReadTokens: Math.round(docTotals.cacheReadTokens * ratio),
						cacheWriteTokens: Math.round(docTotals.cacheWriteTokens * ratio),
						turns: 0,
					});
				}
			}
		} catch {
			// chord_documents / chord_revisions may not exist.
		}
	} catch {
		return [];
	} finally {
		db?.close();
	}

	return turns;
}
