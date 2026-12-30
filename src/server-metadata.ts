import { DatabaseSync } from "node:sqlite";
import type { WorkspaceGroupKind } from "../contract.ts";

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

export interface WorkspaceGroup {
	readonly id: string;
	readonly name: string;
	readonly kind: WorkspaceGroupKind;
	readonly parentName: string | null;
	readonly goal: string | null;
	readonly archived: boolean;
}

export function emptyServerMetadata(): ServerMetadata {
	return {
		providerNames: new Map(),
		workspaces: new Map(),
		coordinators: new Map(),
		sessionCoordinators: new Map(),
	};
}

export function isWorkspaceArchived(ws: WorkspaceRow | undefined): boolean {
	if (!ws) return false;
	return ws.archived !== 0 || (ws.archivedAt ?? 0) > 0;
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
