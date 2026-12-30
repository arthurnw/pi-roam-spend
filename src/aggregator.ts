import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
	CostTotals,
	DailySpendPoint,
	ModelSpend,
	ProviderSpend,
	SpendSnapshot,
	SpendWindowKey,
	WindowBreakdown,
	WorkspaceGroupKind,
	WorkspaceSpend,
} from "../contract.ts";

const DAY_MS = 86_400_000;
const MONTH_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

const KNOWN_PROVIDER_NAMES: Readonly<Record<string, string>> = {
	anthropic: "Anthropic",
	google: "Google",
	openai: "OpenAI",
	"openai-codex": "OpenAI Codex",
	openrouter: "OpenRouter",
	xai: "xAI",
	groq: "Groq",
	mistral: "Mistral",
	deepseek: "DeepSeek",
	bedrock: "AWS Bedrock",
	"amazon-bedrock": "AWS Bedrock",
	vertex: "Google Vertex",
	"google-vertex": "Google Vertex",
	perplexity: "Perplexity",
	together: "Together",
	fireworks: "Fireworks",
	cohere: "Cohere",
	ollama: "Ollama",
};

const COORDINATOR_KINDS = new Set(["anw.coordinators.workspace", "badlogic.coordinator.workspace"]);
const PROJECT_KIND = "pi.coding.project";
const SESSION_KIND = "pi.sessions.session";
const ROOT_KIND = "pi.things.pi";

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

interface FileStamp {
	readonly dbMtimeMs: number;
	readonly dbSize: number;
	readonly walMtimeMs: number;
	readonly walSize: number;
}

interface CachedWorker {
	readonly stamp: FileStamp;
	readonly turns: readonly TurnUsage[];
}

export interface WorkspaceRow {
	readonly workspace: string;
	readonly kind: string;
	readonly name: string;
	readonly parent: string;
	readonly pathText: string;
	readonly archived: number;
	readonly archivedAt?: number;
}

export interface CoordinatorMeta {
	readonly place: string;
	readonly goal: string;
}

export interface ServerMetadata {
	readonly providerNames: ReadonlyMap<string, string>;
	readonly workspaces: ReadonlyMap<string, WorkspaceRow>;
	readonly coordinators: ReadonlyMap<string, CoordinatorMeta>;
	/** Fallback sessionId -> coordinator place workspace ID (from coordinator workspaces & notes tables). */
	readonly sessionCoordinators?: ReadonlyMap<string, string>;
}

interface CachedServerMetadata {
	readonly stamp: FileStamp;
	readonly data: ServerMetadata;
}

interface WorkspaceGroup {
	readonly id: string;
	readonly name: string;
	readonly kind: WorkspaceGroupKind;
	readonly parentName: string | null;
	readonly goal: string | null;
	readonly archived: boolean;
}

export function isWorkspaceArchived(ws: WorkspaceRow | undefined): boolean {
	if (!ws) return false;
	return ws.archived !== 0 || (ws.archivedAt ?? 0) > 0;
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

function readFileStamp(dbPath: string): FileStamp | null {
	const dbStat = statFile(dbPath);
	if (dbStat === null) return null;
	const walStat = statFile(`${dbPath}-wal`);
	return {
		dbMtimeMs: dbStat.mtimeMs,
		dbSize: dbStat.size,
		walMtimeMs: walStat?.mtimeMs ?? 0,
		walSize: walStat?.size ?? 0,
	};
}

async function readFileStampAsync(dbPath: string): Promise<FileStamp | null> {
	const dbStat = await statFileAsync(dbPath);
	if (dbStat === null) return null;
	const walStat = await statFileAsync(`${dbPath}-wal`);
	return {
		dbMtimeMs: dbStat.mtimeMs,
		dbSize: dbStat.size,
		walMtimeMs: walStat?.mtimeMs ?? 0,
		walSize: walStat?.size ?? 0,
	};
}

function yieldEventLoop(): Promise<void> {
	return new Promise((resolve) => setImmediate(resolve));
}

function sameStamp(a: FileStamp, b: FileStamp): boolean {
	return (
		a.dbMtimeMs === b.dbMtimeMs && a.dbSize === b.dbSize && a.walMtimeMs === b.walMtimeMs && a.walSize === b.walSize
	);
}

function safeNumber(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

export function resolveProviderName(providerId: string, providerNames: ReadonlyMap<string, string>): string {
	const normalized = providerId.trim().toLowerCase();
	const fromServer = providerNames.get(normalized);
	if (fromServer) return fromServer;
	const known = KNOWN_PROVIDER_NAMES[normalized];
	if (known) return known;
	if (!normalized) return "Unknown";
	return normalized
		.split(/[-_]+/)
		.filter(Boolean)
		.map((part) => part.charAt(0).toUpperCase() + part.slice(1))
		.join(" ");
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
				let rec: {
					kind?: unknown;
					model?: unknown;
				};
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
						usage?: {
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
						};
					};
					if (msg.role !== "assistant" || !msg.usage?.cost) continue;

					const provider = typeof msg.provider === "string" ? msg.provider.trim().toLowerCase() : "unknown";
					const model = typeof msg.model === "string" ? msg.model.trim() : "unknown";
					const ts = typeof msg.timestamp === "number" && msg.timestamp > 0 ? msg.timestamp : fallbackTs;
					const inputCost = safeNumber(msg.usage.cost.input);
					const outputCost = safeNumber(msg.usage.cost.output);
					const cacheReadCost = safeNumber(msg.usage.cost.cacheRead);
					const cacheWriteCost = safeNumber(msg.usage.cost.cacheWrite);
					const totalCost = safeNumber(msg.usage.cost.total);
					const inputTokens = safeNumber(msg.usage.input);
					const outputTokens = safeNumber(msg.usage.output);
					const cacheReadTokens = safeNumber(msg.usage.cacheRead);
					const cacheWriteTokens = safeNumber(msg.usage.cacheWrite);

					if (ts > latestTs) latestTs = ts;
					const key = `${provider}/${model}`;
					entryCostByKey.set(key, (entryCostByKey.get(key) ?? 0) + totalCost);

					turns.push({
						ts,
						provider,
						model,
						inputCost,
						outputCost,
						cacheReadCost,
						cacheWriteCost,
						totalCost,
						inputTokens,
						outputTokens,
						cacheReadTokens,
						cacheWriteTokens,
						turns: 1,
					});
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
			const docTotalsByKey = new Map<
				string,
				{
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
			>();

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
						const val = rawVal as {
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
						};
						if (!val.cost) continue;
						const { provider, model } = parseProviderModelKey(rawKey);
						const key = `${provider}/${model}`;
						const prev = docTotalsByKey.get(key) ?? {
							inputCost: 0,
							outputCost: 0,
							cacheReadCost: 0,
							cacheWriteCost: 0,
							totalCost: 0,
							inputTokens: 0,
							outputTokens: 0,
							cacheReadTokens: 0,
							cacheWriteTokens: 0,
						};
						prev.inputCost += safeNumber(val.cost.input);
						prev.outputCost += safeNumber(val.cost.output);
						prev.cacheReadCost += safeNumber(val.cost.cacheRead);
						prev.cacheWriteCost += safeNumber(val.cost.cacheWrite);
						prev.totalCost += safeNumber(val.cost.total);
						prev.inputTokens += safeNumber(val.input);
						prev.outputTokens += safeNumber(val.output);
						prev.cacheReadTokens += safeNumber(val.cacheRead);
						prev.cacheWriteTokens += safeNumber(val.cacheWrite);
						docTotalsByKey.set(key, prev);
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

/**
 * Reads provider display names, workspace hierarchy, and coordinator metadata from server/store.sqlite.
 */
export function readServerMetadata(serverDbPath: string): ServerMetadata {
	const providerNames = new Map<string, string>();
	const workspaces = new Map<string, WorkspaceRow>();
	const coordinators = new Map<string, CoordinatorMeta>();
	const sessionCoordinators = new Map<string, string>();

	let db: DatabaseSync | undefined;
	try {
		db = new DatabaseSync(serverDbPath, { readOnly: true });

		// 1. Provider human names: join model-providers with things.
		try {
			const rows = db
				.prepare(
					`SELECT mp.providerType AS providerType, t.name AS name
					 FROM "pi.providers.model-providers:pi.providers.model-providers" mp
					 LEFT JOIN "pi.things.store:pi.things.things" t ON t.thing = mp.provider`,
				)
				.all() as Array<{ providerType: string; name: string | null }>;
			for (const row of rows) {
				const key = row.providerType.trim().toLowerCase();
				if (key && row.name?.trim()) {
					providerNames.set(key, row.name.trim());
				}
			}
		} catch {
			// Providers table absent.
		}

		// 2. Workspaces hierarchy (includes archived sessions & workspaces; never filters archived rows).
		try {
			const rows = db
				.prepare(
					`SELECT workspace, kind, name, parent, pathText, archived, archivedAt
					 FROM "pi.things.store:pi.things.workspaces"`,
				)
				.all() as unknown as WorkspaceRow[];
			for (const row of rows) {
				workspaces.set(row.workspace, row);
			}
		} catch {
			// Older schema without archivedAt column.
			try {
				const rows = db
					.prepare(
						`SELECT workspace, kind, name, parent, pathText, archived
						 FROM "pi.things.store:pi.things.workspaces"`,
					)
					.all() as unknown as WorkspaceRow[];
				for (const row of rows) {
					workspaces.set(row.workspace, row);
				}
			} catch {
				// Workspaces table absent.
			}
		}

		// 3. Coordinator workspaces metadata and session->coordinator fallback mappings
		// (both anw.coordinators and badlogic.coordinator).
		const coordinatorPrefixes = [
			{
				workspacesTable: "anw.coordinators.store:anw.coordinators.workspaces",
				notesTable: "anw.coordinators.store:anw.coordinators.notes",
			},
			{
				workspacesTable: "badlogic.coordinator.store:badlogic.coordinator.workspaces",
				notesTable: "badlogic.coordinator.store:badlogic.coordinator.notes",
			},
		] as const;

		for (const { workspacesTable, notesTable } of coordinatorPrefixes) {
			const coordIdToPlace = new Map<string, string>();
			try {
				const rows = db
					.prepare(`SELECT coordinator, place, goal, session FROM "${workspacesTable}"`)
					.all() as Array<{
					coordinator: string;
					place: string;
					goal: string;
					session: string;
				}>;
				for (const row of rows) {
					if (row.place) {
						coordinators.set(row.place, { place: row.place, goal: row.goal ?? "" });
						if (row.coordinator) coordIdToPlace.set(row.coordinator, row.place);
						if (row.session) sessionCoordinators.set(row.session, row.place);
					}
				}
			} catch {
				// Fallback for minimal schema with only (place, goal).
				try {
					const rows = db.prepare(`SELECT place, goal FROM "${workspacesTable}"`).all() as Array<{
						place: string;
						goal: string;
					}>;
					for (const row of rows) {
						if (row.place) {
							coordinators.set(row.place, { place: row.place, goal: row.goal ?? "" });
						}
					}
				} catch {
					// Optional plugin table may not exist.
				}
			}

			if (coordIdToPlace.size > 0) {
				try {
					const noteRows = db.prepare(`SELECT coordinator, session FROM "${notesTable}"`).all() as Array<{
						coordinator: string;
						session: string;
					}>;
					for (const note of noteRows) {
						const place = coordIdToPlace.get(note.coordinator);
						if (place && note.session) {
							sessionCoordinators.set(note.session, place);
						}
					}
				} catch {
					// Notes table absent.
				}
			}
		}
	} catch {
		// Server DB absent or unreadable.
	} finally {
		db?.close();
	}

	return { providerNames, workspaces, coordinators, sessionCoordinators };
}

function buildCoordinatorGroup(placeId: string, meta: ServerMetadata): WorkspaceGroup {
	const ancestor = meta.workspaces.get(placeId);
	const parentWs = ancestor?.parent ? meta.workspaces.get(ancestor.parent) : undefined;
	const parentName = parentWs && parentWs.kind !== ROOT_KIND ? parentWs.name : null;
	const coordMeta = meta.coordinators.get(placeId);
	const goal = coordMeta?.goal.trim() ? coordMeta.goal.trim() : null;
	return {
		id: placeId,
		name: ancestor?.name || "Coordinator",
		kind: "coordinator",
		parentName,
		goal,
		archived: isWorkspaceArchived(ancestor),
	};
}

function collectAncestorIds(ws: WorkspaceRow, meta: ServerMetadata): string[] {
	const seen = new Set<string>([ws.workspace]);
	const ancestors: string[] = [];

	// Prefer pathText nearest-ancestor-first.
	const pathSegments = ws.pathText
		.split("/")
		.filter((seg) => seg.length > 0 && seg !== ws.workspace)
		.reverse();
	for (const seg of pathSegments) {
		if (!seen.has(seg)) {
			seen.add(seg);
			ancestors.push(seg);
		}
	}

	// Also walk explicit parent links in case pathText was cleared or stale.
	let curParent = ws.parent;
	while (curParent && !seen.has(curParent)) {
		seen.add(curParent);
		ancestors.push(curParent);
		curParent = meta.workspaces.get(curParent)?.parent ?? "";
	}

	return ancestors;
}

/**
 * Resolves a session ID to its rollup group:
 * - Coordinator workspace if any ancestor is a coordinator workspace (or linked in coordinator notes)
 * - Project / parent workspace if nested under a non-root workspace
 * - Standalone session if direct child of root
 * - Unassigned bucket if missing from workspace table and coordinator notes
 */
export function resolveWorkspaceGroup(sessionId: string, meta: ServerMetadata): WorkspaceGroup {
	const ws = meta.workspaces.get(sessionId);
	if (!ws) {
		const fallbackCoordPlace = meta.sessionCoordinators?.get(sessionId);
		if (fallbackCoordPlace) {
			return buildCoordinatorGroup(fallbackCoordPlace, meta);
		}
		return {
			id: "__unassigned__",
			name: "Unassigned sessions",
			kind: "other",
			parentName: null,
			goal: null,
			archived: false,
		};
	}

	const ancestorIds = collectAncestorIds(ws, meta);

	// 1. Prefer rolling up under a Coordinator workspace if one is an ancestor.
	for (const ancestorId of ancestorIds) {
		const ancestor = meta.workspaces.get(ancestorId);
		if (!ancestor) continue;
		if (COORDINATOR_KINDS.has(ancestor.kind) || meta.coordinators.has(ancestor.workspace)) {
			return buildCoordinatorGroup(ancestor.workspace, meta);
		}
	}

	// 1b. Fallback to coordinator notes / workspaces table if parent/pathText was detached.
	const fallbackCoordPlace = meta.sessionCoordinators?.get(sessionId);
	if (fallbackCoordPlace) {
		return buildCoordinatorGroup(fallbackCoordPlace, meta);
	}

	// 2. Otherwise roll up under the nearest non-root Project or Workspace ancestor.
	for (const ancestorId of ancestorIds) {
		const ancestor = meta.workspaces.get(ancestorId);
		if (!ancestor || ancestor.kind === ROOT_KIND) continue;
		const kind: WorkspaceGroupKind = ancestor.kind === PROJECT_KIND ? "project" : "workspace";
		const parentWs = ancestor.parent ? meta.workspaces.get(ancestor.parent) : undefined;
		const parentName = parentWs && parentWs.kind !== ROOT_KIND ? parentWs.name : null;
		return {
			id: ancestor.workspace,
			name: ancestor.name || "Workspace",
			kind,
			parentName,
			goal: null,
			archived: isWorkspaceArchived(ancestor),
		};
	}

	// 3. Standalone session (direct child of root).
	const kind: WorkspaceGroupKind = ws.kind === SESSION_KIND ? "session" : "workspace";
	return {
		id: ws.workspace,
		name: ws.name || sessionId.slice(0, 8),
		kind,
		parentName: null,
		goal: null,
		archived: isWorkspaceArchived(ws),
	};
}

/** Converts a UTC timestamp (ms) into a local YYYY-MM-DD key using JS timezoneOffsetMinutes (e.g. PST = +480). */
export function localDateKey(utcMs: number, tzOffsetMinutes: number): string {
	const d = new Date(utcMs - tzOffsetMinutes * 60_000);
	const y = d.getUTCFullYear();
	const m = String(d.getUTCMonth() + 1).padStart(2, "0");
	const day = String(d.getUTCDate()).padStart(2, "0");
	return `${y}-${m}-${day}`;
}

function formatDayLabel(dateKey: string): string {
	const parts = dateKey.split("-");
	const monthIdx = Number(parts[1]) - 1;
	const day = Number(parts[2]);
	const monthName = MONTH_SHORT[monthIdx] ?? parts[1];
	return `${monthName} ${day}`;
}

/** Returns UTC ms corresponding to 00:00:00.000 of the local day containing `utcMs`. */
export function startOfLocalDayUtcMs(utcMs: number, tzOffsetMinutes: number): number {
	const localMs = utcMs - tzOffsetMinutes * 60_000;
	const localDayStart = Math.floor(localMs / DAY_MS) * DAY_MS;
	return localDayStart + tzOffsetMinutes * 60_000;
}

function addDaysToDateKey(dateKey: string, deltaDays: number): string {
	const [y, m, d] = dateKey.split("-").map(Number);
	const dt = new Date(Date.UTC(y ?? 1970, (m ?? 1) - 1, (d ?? 1) + deltaDays));
	const yy = dt.getUTCFullYear();
	const mm = String(dt.getUTCMonth() + 1).padStart(2, "0");
	const dd = String(dt.getUTCDate()).padStart(2, "0");
	return `${yy}-${mm}-${dd}`;
}

export interface SessionTurns {
	readonly sessionId: string;
	readonly turns: readonly TurnUsage[];
}

/**
 * Pure aggregation function: builds a WindowBreakdown for `windowKey` ("7d" | "30d" | "all")
 * from parsed worker turns and server metadata.
 */
export function aggregateWindow(
	sessions: readonly SessionTurns[],
	meta: ServerMetadata,
	windowKey: SpendWindowKey,
	nowMs: number,
	tzOffsetMinutes: number,
): WindowBreakdown {
	const todayStartUtc = startOfLocalDayUtcMs(nowMs, tzOffsetMinutes);
	const todayKey = localDateKey(nowMs, tzOffsetMinutes);
	const cutoffUtc =
		windowKey === "7d"
			? todayStartUtc - 6 * DAY_MS
			: windowKey === "30d"
				? todayStartUtc - 29 * DAY_MS
				: Number.NEGATIVE_INFINITY;

	const totals: {
		totalCost: number;
		inputCost: number;
		outputCost: number;
		cacheReadCost: number;
		cacheWriteCost: number;
		inputTokens: number;
		outputTokens: number;
		cacheReadTokens: number;
		cacheWriteTokens: number;
		turns: number;
		sessions: number;
	} = {
		totalCost: 0,
		inputCost: 0,
		outputCost: 0,
		cacheReadCost: 0,
		cacheWriteCost: 0,
		inputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		turns: 0,
		sessions: 0,
	};

	const providerMap = new Map<
		string,
		{
			id: string;
			name: string;
			totalCost: number;
			inputCost: number;
			outputCost: number;
			cacheReadCost: number;
			cacheWriteCost: number;
			inputTokens: number;
			outputTokens: number;
			cacheReadTokens: number;
			cacheWriteTokens: number;
			turns: number;
		}
	>();

	const modelMap = new Map<
		string,
		{
			id: string;
			providerId: string;
			providerName: string;
			model: string;
			totalCost: number;
			inputCost: number;
			outputCost: number;
			cacheReadCost: number;
			cacheWriteCost: number;
			inputTokens: number;
			outputTokens: number;
			cacheReadTokens: number;
			cacheWriteTokens: number;
			turns: number;
		}
	>();

	const workspaceMap = new Map<
		string,
		{
			group: WorkspaceGroup;
			sessionIds: Set<string>;
			archivedSessionIds: Set<string>;
			archivedCost: number;
			providerCosts: Map<string, number>;
			turns: number;
			totalCost: number;
			inputCost: number;
			outputCost: number;
			cacheReadCost: number;
			cacheWriteCost: number;
		}
	>();

	const dailyMap = new Map<
		string,
		{
			totalCost: number;
			turns: number;
			byProvider: Record<string, number>;
		}
	>();

	let earliestKey: string | null = null;

	for (const session of sessions) {
		let sessionHasUsage = false;
		const wsGroup = resolveWorkspaceGroup(session.sessionId, meta);
		const sessionArchived = isWorkspaceArchived(meta.workspaces.get(session.sessionId));

		for (const turn of session.turns) {
			if (turn.ts < cutoffUtc) continue;
			sessionHasUsage = true;

			totals.totalCost += turn.totalCost;
			totals.inputCost += turn.inputCost;
			totals.outputCost += turn.outputCost;
			totals.cacheReadCost += turn.cacheReadCost;
			totals.cacheWriteCost += turn.cacheWriteCost;
			totals.inputTokens += turn.inputTokens;
			totals.outputTokens += turn.outputTokens;
			totals.cacheReadTokens += turn.cacheReadTokens;
			totals.cacheWriteTokens += turn.cacheWriteTokens;
			totals.turns += turn.turns;

			const providerId = turn.provider || "unknown";
			const providerName = resolveProviderName(providerId, meta.providerNames);

			let prov = providerMap.get(providerId);
			if (!prov) {
				prov = {
					id: providerId,
					name: providerName,
					totalCost: 0,
					inputCost: 0,
					outputCost: 0,
					cacheReadCost: 0,
					cacheWriteCost: 0,
					inputTokens: 0,
					outputTokens: 0,
					cacheReadTokens: 0,
					cacheWriteTokens: 0,
					turns: 0,
				};
				providerMap.set(providerId, prov);
			}
			prov.totalCost += turn.totalCost;
			prov.inputCost += turn.inputCost;
			prov.outputCost += turn.outputCost;
			prov.cacheReadCost += turn.cacheReadCost;
			prov.cacheWriteCost += turn.cacheWriteCost;
			prov.inputTokens += turn.inputTokens;
			prov.outputTokens += turn.outputTokens;
			prov.cacheReadTokens += turn.cacheReadTokens;
			prov.cacheWriteTokens += turn.cacheWriteTokens;
			prov.turns += turn.turns;

			const modelKey = `${providerId}/${turn.model}`;
			let mod = modelMap.get(modelKey);
			if (!mod) {
				mod = {
					id: modelKey,
					providerId,
					providerName,
					model: turn.model,
					totalCost: 0,
					inputCost: 0,
					outputCost: 0,
					cacheReadCost: 0,
					cacheWriteCost: 0,
					inputTokens: 0,
					outputTokens: 0,
					cacheReadTokens: 0,
					cacheWriteTokens: 0,
					turns: 0,
				};
				modelMap.set(modelKey, mod);
			}
			mod.totalCost += turn.totalCost;
			mod.inputCost += turn.inputCost;
			mod.outputCost += turn.outputCost;
			mod.cacheReadCost += turn.cacheReadCost;
			mod.cacheWriteCost += turn.cacheWriteCost;
			mod.inputTokens += turn.inputTokens;
			mod.outputTokens += turn.outputTokens;
			mod.cacheReadTokens += turn.cacheReadTokens;
			mod.cacheWriteTokens += turn.cacheWriteTokens;
			mod.turns += turn.turns;

			let wsAgg = workspaceMap.get(wsGroup.id);
			if (!wsAgg) {
				wsAgg = {
					group: wsGroup,
					sessionIds: new Set(),
					archivedSessionIds: new Set(),
					archivedCost: 0,
					providerCosts: new Map(),
					turns: 0,
					totalCost: 0,
					inputCost: 0,
					outputCost: 0,
					cacheReadCost: 0,
					cacheWriteCost: 0,
				};
				workspaceMap.set(wsGroup.id, wsAgg);
			}
			wsAgg.sessionIds.add(session.sessionId);
			if (sessionArchived) {
				wsAgg.archivedSessionIds.add(session.sessionId);
				wsAgg.archivedCost += turn.totalCost;
			}
			wsAgg.providerCosts.set(providerName, (wsAgg.providerCosts.get(providerName) ?? 0) + turn.totalCost);
			wsAgg.turns += turn.turns;
			wsAgg.totalCost += turn.totalCost;
			wsAgg.inputCost += turn.inputCost;
			wsAgg.outputCost += turn.outputCost;
			wsAgg.cacheReadCost += turn.cacheReadCost;
			wsAgg.cacheWriteCost += turn.cacheWriteCost;

			const dayKey = localDateKey(turn.ts, tzOffsetMinutes);
			if (earliestKey === null || dayKey < earliestKey) earliestKey = dayKey;
			let dayAgg = dailyMap.get(dayKey);
			if (!dayAgg) {
				dayAgg = { totalCost: 0, turns: 0, byProvider: {} };
				dailyMap.set(dayKey, dayAgg);
			}
			dayAgg.totalCost += turn.totalCost;
			dayAgg.turns += turn.turns;
			dayAgg.byProvider[providerId] = (dayAgg.byProvider[providerId] ?? 0) + turn.totalCost;
		}

		if (sessionHasUsage) totals.sessions += 1;
	}

	const denom = totals.totalCost > 0 ? totals.totalCost : 1;

	const byProvider: ProviderSpend[] = [...providerMap.values()]
		.sort((a, b) => b.totalCost - a.totalCost)
		.map((p) => ({ ...p, share: totals.totalCost > 0 ? p.totalCost / denom : 0 }));

	const byModel: ModelSpend[] = [...modelMap.values()]
		.sort((a, b) => b.totalCost - a.totalCost)
		.map((m) => ({ ...m, share: totals.totalCost > 0 ? m.totalCost / denom : 0 }));

	const byWorkspace: WorkspaceSpend[] = [...workspaceMap.values()]
		.sort((a, b) => b.totalCost - a.totalCost)
		.map((w) => {
			let topProvider: string | null = null;
			let topCost = -1;
			for (const [pName, cost] of w.providerCosts) {
				if (cost > topCost) {
					topCost = cost;
					topProvider = pName;
				}
			}
			return {
				id: w.group.id,
				name: w.group.name,
				kind: w.group.kind,
				parentName: w.group.parentName,
				goal: w.group.goal,
				sessionCount: w.sessionIds.size,
				archivedSessionCount: w.archivedSessionIds.size,
				archivedCost: w.archivedCost,
				archived: w.group.archived,
				turns: w.turns,
				totalCost: w.totalCost,
				inputCost: w.inputCost,
				outputCost: w.outputCost,
				cacheReadCost: w.cacheReadCost,
				cacheWriteCost: w.cacheWriteCost,
				share: totals.totalCost > 0 ? w.totalCost / denom : 0,
				topProvider,
			};
		});

	// Build chronological daily series.
	const toProviderSegments = (byProvider: Record<string, number>) =>
		Object.entries(byProvider)
			.filter(([, cost]) => cost > 0)
			.sort((a, b) => b[1] - a[1])
			.map(([providerId, cost]) => ({ providerId, cost }));

	const daily: DailySpendPoint[] = [];
	if (windowKey === "7d" || windowKey === "30d") {
		const days = windowKey === "7d" ? 7 : 30;
		const startKey = addDaysToDateKey(todayKey, -(days - 1));
		for (let i = 0; i < days; i++) {
			const date = addDaysToDateKey(startKey, i);
			const bucket = dailyMap.get(date);
			daily.push({
				date,
				label: formatDayLabel(date),
				totalCost: bucket?.totalCost ?? 0,
				turns: bucket?.turns ?? 0,
				byProvider: bucket ? toProviderSegments(bucket.byProvider) : [],
			});
		}
	} else if (earliestKey !== null) {
		const endKey = todayKey > earliestKey ? todayKey : earliestKey;
		// Fill contiguous days if span <= 90 days; otherwise emit active days in chronological order.
		const startMs = Date.parse(`${earliestKey}T00:00:00Z`);
		const endMs = Date.parse(`${endKey}T00:00:00Z`);
		const spanDays = Math.round((endMs - startMs) / DAY_MS) + 1;
		if (spanDays <= 90) {
			for (let i = 0; i < spanDays; i++) {
				const date = addDaysToDateKey(earliestKey, i);
				const bucket = dailyMap.get(date);
				daily.push({
					date,
					label: formatDayLabel(date),
					totalCost: bucket?.totalCost ?? 0,
					turns: bucket?.turns ?? 0,
					byProvider: bucket ? toProviderSegments(bucket.byProvider) : [],
				});
			}
		} else {
			for (const date of [...dailyMap.keys()].sort()) {
				const bucket = dailyMap.get(date);
				if (!bucket) continue;
				daily.push({
					date,
					label: formatDayLabel(date),
					totalCost: bucket.totalCost,
					turns: bucket.turns,
					byProvider: toProviderSegments(bucket.byProvider),
				});
			}
		}
	}

	const finalTotals: CostTotals = { ...totals };
	return {
		window: windowKey,
		totals: finalTotals,
		byProvider,
		byModel,
		byWorkspace,
		daily,
	};
}

/**
 * Stateful read-only aggregator with in-memory per-worker `(mtimeMs, size)` caching.
 */
export class SpendAggregator {
	readonly #dataDir: string;
	readonly #workerCache = new Map<string, CachedWorker>();
	#serverMetaCache: CachedServerMetadata | null = null;

	constructor(dataDir: string) {
		this.#dataDir = dataDir;
	}

	snapshot(
		options: { readonly nowMs?: number; readonly tzOffsetMinutes?: number; readonly forceRefresh?: boolean } = {},
	): SpendSnapshot {
		const nowMs = options.nowMs ?? Date.now();
		const tzOffsetMinutes = options.tzOffsetMinutes ?? new Date(nowMs).getTimezoneOffset();
		const forceRefresh = options.forceRefresh ?? false;

		const meta = this.#loadServerMetadata(forceRefresh);
		const workersDir = path.join(this.#dataDir, "workers");

		let entries: string[] = [];
		try {
			entries = fs.readdirSync(workersDir);
		} catch {
			entries = [];
		}

		const presentIds = new Set<string>();
		const sessions: SessionTurns[] = [];
		let cachedWorkerCount = 0;

		for (const sessionId of entries) {
			const dbPath = path.join(workersDir, sessionId, "store.sqlite");
			const stamp = readFileStamp(dbPath);
			if (stamp === null) continue;
			presentIds.add(sessionId);

			const cached = this.#workerCache.get(sessionId);
			if (!forceRefresh && cached && sameStamp(cached.stamp, stamp)) {
				cachedWorkerCount += 1;
				sessions.push({ sessionId, turns: cached.turns });
				continue;
			}

			const turns = parseWorkerDatabase(dbPath, stamp.dbMtimeMs);
			this.#workerCache.set(sessionId, { stamp, turns });
			sessions.push({ sessionId, turns });
		}

		// Evict deleted workers from cache.
		for (const id of this.#workerCache.keys()) {
			if (!presentIds.has(id)) this.#workerCache.delete(id);
		}

		return {
			generatedAt: nowMs,
			workerCount: sessions.length,
			cachedWorkerCount,
			windows: {
				"7d": aggregateWindow(sessions, meta, "7d", nowMs, tzOffsetMinutes),
				"30d": aggregateWindow(sessions, meta, "30d", nowMs, tzOffsetMinutes),
				all: aggregateWindow(sessions, meta, "all", nowMs, tzOffsetMinutes),
			},
		};
	}

	/**
	 * Non-blocking variant of `snapshot()` for server RPC handlers: uses async filesystem calls
	 * and yields periodically between uncached SQLite parses so large worker counts don't stall
	 * the Node.js event loop.
	 */
	async snapshotAsync(
		options: { readonly nowMs?: number; readonly tzOffsetMinutes?: number; readonly forceRefresh?: boolean } = {},
	): Promise<SpendSnapshot> {
		const nowMs = options.nowMs ?? Date.now();
		const tzOffsetMinutes = options.tzOffsetMinutes ?? new Date(nowMs).getTimezoneOffset();
		const forceRefresh = options.forceRefresh ?? false;

		const meta = await this.#loadServerMetadataAsync(forceRefresh);
		const workersDir = path.join(this.#dataDir, "workers");

		let entries: string[] = [];
		try {
			entries = await fsp.readdir(workersDir);
		} catch {
			entries = [];
		}

		const presentIds = new Set<string>();
		const sessions: SessionTurns[] = [];
		let cachedWorkerCount = 0;
		let parsedSinceYield = 0;

		for (const sessionId of entries) {
			const dbPath = path.join(workersDir, sessionId, "store.sqlite");
			const stamp = await readFileStampAsync(dbPath);
			if (stamp === null) continue;
			presentIds.add(sessionId);

			const cached = this.#workerCache.get(sessionId);
			if (!forceRefresh && cached && sameStamp(cached.stamp, stamp)) {
				cachedWorkerCount += 1;
				sessions.push({ sessionId, turns: cached.turns });
				continue;
			}

			const turns = parseWorkerDatabase(dbPath, stamp.dbMtimeMs);
			this.#workerCache.set(sessionId, { stamp, turns });
			sessions.push({ sessionId, turns });

			parsedSinceYield += 1;
			if (parsedSinceYield >= 4) {
				parsedSinceYield = 0;
				await yieldEventLoop();
			}
		}

		// Evict deleted workers from cache.
		for (const id of this.#workerCache.keys()) {
			if (!presentIds.has(id)) this.#workerCache.delete(id);
		}

		return {
			generatedAt: nowMs,
			workerCount: sessions.length,
			cachedWorkerCount,
			windows: {
				"7d": aggregateWindow(sessions, meta, "7d", nowMs, tzOffsetMinutes),
				"30d": aggregateWindow(sessions, meta, "30d", nowMs, tzOffsetMinutes),
				all: aggregateWindow(sessions, meta, "all", nowMs, tzOffsetMinutes),
			},
		};
	}

	#loadServerMetadata(forceRefresh: boolean): ServerMetadata {
		const serverDbPath = path.join(this.#dataDir, "server", "store.sqlite");
		const stamp = readFileStamp(serverDbPath);
		if (stamp === null) {
			this.#serverMetaCache = null;
			return {
				providerNames: new Map(),
				workspaces: new Map(),
				coordinators: new Map(),
				sessionCoordinators: new Map(),
			};
		}
		if (!forceRefresh && this.#serverMetaCache && sameStamp(this.#serverMetaCache.stamp, stamp)) {
			return this.#serverMetaCache.data;
		}
		const data = readServerMetadata(serverDbPath);
		this.#serverMetaCache = { stamp, data };
		return data;
	}

	async #loadServerMetadataAsync(forceRefresh: boolean): Promise<ServerMetadata> {
		const serverDbPath = path.join(this.#dataDir, "server", "store.sqlite");
		const stamp = await readFileStampAsync(serverDbPath);
		if (stamp === null) {
			this.#serverMetaCache = null;
			return {
				providerNames: new Map(),
				workspaces: new Map(),
				coordinators: new Map(),
				sessionCoordinators: new Map(),
			};
		}
		if (!forceRefresh && this.#serverMetaCache && sameStamp(this.#serverMetaCache.stamp, stamp)) {
			return this.#serverMetaCache.data;
		}
		const data = readServerMetadata(serverDbPath);
		this.#serverMetaCache = { stamp, data };
		return data;
	}
}
