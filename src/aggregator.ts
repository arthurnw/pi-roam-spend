import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type { SpendSnapshot } from "../contract.ts";
import { emptyServerMetadata, readServerMetadata, type ServerMetadata } from "./server-metadata.ts";
import { aggregateWindow, type SessionTurns } from "./window-aggregate.ts";
import {
	type FileStamp,
	parseWorkerDatabase,
	readFileStamp,
	readFileStampAsync,
	sameStamp,
	type TurnUsage,
} from "./worker-parser.ts";

export {
	type CoordinatorMeta,
	isWorkspaceArchived,
	readServerMetadata,
	resolveProviderName,
	resolveWorkspaceGroup,
	type ServerMetadata,
	type WorkspaceRow,
} from "./server-metadata.ts";
export { aggregateWindow, localDateKey, type SessionTurns, startOfLocalDayUtcMs } from "./window-aggregate.ts";
export { parseWorkerDatabase, type TurnUsage } from "./worker-parser.ts";

interface CachedWorker {
	readonly stamp: FileStamp;
	readonly turns: readonly TurnUsage[];
}

interface CachedServerMetadata {
	readonly stamp: FileStamp;
	readonly data: ServerMetadata;
}

export interface SnapshotOptions {
	readonly nowMs?: number;
	readonly tzOffsetMinutes?: number;
	readonly forceRefresh?: boolean;
}

function yieldEventLoop(): Promise<void> {
	return new Promise((resolve) => setImmediate(resolve));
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

	snapshot(options: SnapshotOptions = {}): SpendSnapshot {
		const { nowMs, tzOffsetMinutes, forceRefresh } = this.#normalizeOptions(options);
		const serverDbPath = path.join(this.#dataDir, "server", "store.sqlite");
		const meta = this.#resolveServerMetadata(readFileStamp(serverDbPath), serverDbPath, forceRefresh);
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
			const resolved = this.#resolveWorker(sessionId, dbPath, stamp, forceRefresh);
			if (resolved.fromCache) cachedWorkerCount += 1;
			sessions.push({ sessionId, turns: resolved.turns });
		}

		return this.#finalizeSnapshot(presentIds, sessions, cachedWorkerCount, meta, nowMs, tzOffsetMinutes);
	}

	/**
	 * Non-blocking variant of `snapshot()` for server RPC handlers: uses async filesystem calls
	 * and yields periodically between uncached SQLite parses so large worker counts don't stall
	 * the Node.js event loop.
	 */
	async snapshotAsync(options: SnapshotOptions = {}): Promise<SpendSnapshot> {
		const { nowMs, tzOffsetMinutes, forceRefresh } = this.#normalizeOptions(options);
		const serverDbPath = path.join(this.#dataDir, "server", "store.sqlite");
		const meta = this.#resolveServerMetadata(await readFileStampAsync(serverDbPath), serverDbPath, forceRefresh);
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
			const resolved = this.#resolveWorker(sessionId, dbPath, stamp, forceRefresh);
			if (resolved.fromCache) {
				cachedWorkerCount += 1;
			} else {
				parsedSinceYield += 1;
				if (parsedSinceYield >= 4) {
					parsedSinceYield = 0;
					await yieldEventLoop();
				}
			}
			sessions.push({ sessionId, turns: resolved.turns });
		}

		return this.#finalizeSnapshot(presentIds, sessions, cachedWorkerCount, meta, nowMs, tzOffsetMinutes);
	}

	#normalizeOptions(options: SnapshotOptions): { nowMs: number; tzOffsetMinutes: number; forceRefresh: boolean } {
		const nowMs = options.nowMs ?? Date.now();
		return {
			nowMs,
			tzOffsetMinutes: options.tzOffsetMinutes ?? new Date(nowMs).getTimezoneOffset(),
			forceRefresh: options.forceRefresh ?? false,
		};
	}

	#resolveWorker(
		sessionId: string,
		dbPath: string,
		stamp: FileStamp,
		forceRefresh: boolean,
	): { turns: readonly TurnUsage[]; fromCache: boolean } {
		const cached = this.#workerCache.get(sessionId);
		if (!forceRefresh && cached && sameStamp(cached.stamp, stamp)) {
			return { turns: cached.turns, fromCache: true };
		}
		const turns = parseWorkerDatabase(dbPath, stamp.dbMtimeMs);
		this.#workerCache.set(sessionId, { stamp, turns });
		return { turns, fromCache: false };
	}

	#resolveServerMetadata(stamp: FileStamp | null, serverDbPath: string, forceRefresh: boolean): ServerMetadata {
		if (stamp === null) {
			this.#serverMetaCache = null;
			return emptyServerMetadata();
		}
		if (!forceRefresh && this.#serverMetaCache && sameStamp(this.#serverMetaCache.stamp, stamp)) {
			return this.#serverMetaCache.data;
		}
		const data = readServerMetadata(serverDbPath);
		this.#serverMetaCache = { stamp, data };
		return data;
	}

	#finalizeSnapshot(
		presentIds: ReadonlySet<string>,
		sessions: readonly SessionTurns[],
		cachedWorkerCount: number,
		meta: ServerMetadata,
		nowMs: number,
		tzOffsetMinutes: number,
	): SpendSnapshot {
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
}
