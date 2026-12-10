import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const OWNERSHIP_FILE = ".pi-session-tmp.json";

interface Allocation {
	directory: string;
	recovered?: boolean;
}

class OwnershipError extends Error {
	constructor(directory: string, reason: string) {
		super(`Session temporary-directory ownership is unverified (${reason}): ${directory}`);
	}
}

function sessionTmpPaths(cwd: string, sessionId: string): [string, string, string] {
	if (typeof sessionId !== "string" || !/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(sessionId)) {
		throw new Error("Missing or unsafe session ID; refusing shared temporary-directory access");
	}
	const agents = join(resolve(cwd), ".agents");
	const tmp = join(agents, "tmp");
	return [agents, tmp, join(tmp, sessionId)];
}

async function checkDirectory(path: string): Promise<void> {
	const stats = await lstat(path);
	if (!stats.isDirectory() || stats.isSymbolicLink()) {
		throw new Error(`Refusing non-directory or symbolic-link temporary path: ${path}`);
	}
}

async function checkOwnership(directory: string, sessionId: string): Promise<void> {
	try {
		const marker = join(directory, OWNERSHIP_FILE);
		const stats = await lstat(marker);
		if (!stats.isFile() || stats.isSymbolicLink() || stats.size > 1024) {
			throw new OwnershipError(directory, "invalid marker");
		}
		const owner = JSON.parse(await readFile(marker, "utf8"));
		if (owner?.extension !== "pi-cleanup-agent-tmp" || owner.version !== 1 || owner.sessionId !== sessionId) {
			throw new OwnershipError(directory, "mismatched marker");
		}
	} catch (error) {
		if (error instanceof OwnershipError) throw error;
		const reason = (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing marker" :
			error instanceof SyntaxError ? "malformed marker" : "unreadable marker";
		throw new OwnershipError(directory, reason);
	}
}

async function makeDirectory(path: string): Promise<boolean> {
	let created = false;
	try {
		await mkdir(path, { mode: 0o700 });
		created = true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
	}
	await checkDirectory(path);
	return created;
}

async function markNewDirectory(directory: string, sessionId: string): Promise<void> {
	await writeFile(join(directory, OWNERSHIP_FILE), JSON.stringify({
		extension: "pi-cleanup-agent-tmp", version: 1, sessionId,
	}) + "\n", { flag: "wx", mode: 0o600 });
	await checkOwnership(directory, sessionId);
}

async function ensureSessionTmp(cwd: string, sessionId: string, previous?: Allocation): Promise<Allocation> {
	const [agents, tmp, standard] = sessionTmpPaths(cwd, sessionId);
	await makeDirectory(agents);
	await makeDirectory(tmp);
	const directory = previous?.directory ?? standard;
	// Never recreate or stamp a previously allocated directory if it disappeared.
	if (!previous && await makeDirectory(directory)) {
		await markNewDirectory(directory, sessionId);
		return { directory };
	}
	if (previous) {
		try {
			await checkDirectory(directory);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			return newRecovery(tmp, sessionId);
		}
	}
	try {
		await checkOwnership(directory, sessionId);
		return previous ?? { directory };
	} catch (error) {
		if (!(error instanceof OwnershipError)) throw error;
		// The collided directory is evidence, not ours to adopt, move, mark or delete.
		return newRecovery(tmp, sessionId);
	}
}

async function newRecovery(tmp: string, sessionId: string): Promise<Allocation> {
	// A fixed-size prefix also supports session IDs near the filesystem name limit.
	const directory = await mkdtemp(join(tmp, "pi-session-"));
	await checkDirectory(directory);
	await markNewDirectory(directory, sessionId);
	return { directory, recovered: true };
}

export async function cleanAgentTmp(cwd: string, sessionId: string, directory?: string): Promise<void> {
	try {
		const [agents, tmp, standard] = sessionTmpPaths(cwd, sessionId);
		const target = directory ?? standard;
		if (dirname(target) !== tmp) throw new Error("Refusing cleanup outside the session temporary root");
		for (const path of [agents, tmp, target]) await checkDirectory(path);
		await checkOwnership(target, sessionId);
		await rm(target, { recursive: true, force: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		console.error("[cleanup-agent-tmp] Session cleanup skipped:", error);
	}
}

export default function (pi: ExtensionAPI) {
	// Scope allocations to this extension runtime, project and logical session. The
	// promise chain serializes same-ID initialization before any marker is exposed.
	const allocations = new Map<string, Promise<Allocation>>();

	pi.on("before_agent_start", async (event, ctx) => {
		const sessionId = ctx.sessionManager.getSessionId();
		sessionTmpPaths(ctx.cwd, sessionId);
		const key = JSON.stringify([resolve(ctx.cwd), sessionId]);
		const previous = allocations.get(key);
		const pending = (async () => ensureSessionTmp(ctx.cwd, sessionId, await previous))();
		allocations.set(key, pending);
		let allocation: Allocation;
		try {
			allocation = await pending;
		} catch (error) {
			if (allocations.get(key) === pending) allocations.delete(key);
			throw error;
		}
		const guidance = "## Session temporary files\n" +
			`- Your session ID is ${sessionId}. Save temporary files, scratch scripts, and intermediate outputs under ${JSON.stringify(allocation.directory)}. Create subfolders there as needed.\n` +
			"- Each agent and subagent uses its own session ID and its own session directory. Subagents must not reuse the parent agent's temporary directory.\n" +
			`- Keep ${OWNERSHIP_FILE} intact; the extension uses this metadata to verify ownership before cleanup.\n` +
			"- The extension removes only your allocated session directory on graceful quit. Keep deliverables and files needed after this session in an explicitly chosen persistent location.\n" +
			"- Leave other session directories and legacy shared temporary files untouched. This session directory is temporary storage, not a durable cache.\n" +
			(allocation.recovered ? "- An unverified or missing previous scratch directory was not adopted or marked. A fresh verified directory is allocated above; leave all retained evidence untouched.\n" : "");
		if (event.systemPromptOptions) {
			event.systemPromptOptions.sections.session_tmp = guidance;
			return;
		}
		return { systemPrompt: `${event.systemPrompt}\n\n${guidance}` };
	});

	pi.on("session_shutdown", async (event, ctx) => {
		if (event.reason !== "quit") return;
		const key = JSON.stringify([resolve(ctx.cwd), ctx.sessionManager?.getSessionId()]);
		const pending = allocations.get(key);
		if (!pending) return;
		try {
			const allocation = await pending;
			await cleanAgentTmp(ctx.cwd, ctx.sessionManager.getSessionId(), allocation.directory);
		} finally {
			allocations.delete(key);
		}
	});
}
