import { lstat, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

const OWNERSHIP_FILE = ".pi-session-tmp.json";

function sessionTmpPaths(cwd: string, sessionId: string) {
	if (typeof sessionId !== "string" || !/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(sessionId)) {
		throw new Error("Missing or unsafe session ID; refusing shared temporary-directory access");
	}
	// Namespace custom session IDs by project without touching a possibly remote cwd.
	const agent = getAgentDir();
	const tmp = join(agent, "tmp");
	const sessions = join(tmp, "sessions");
	const key = createHash("sha256").update(resolve(cwd)).digest("hex").slice(0, 24);
	const project = join(sessions, key);
	const directory = join(project, sessionId);
	return { paths: [agent, tmp, sessions, project, directory], directory };
}

async function checkDirectory(path: string): Promise<void> {
	const stats = await lstat(path);
	if (!stats.isDirectory() || stats.isSymbolicLink()) {
		throw new Error(`Refusing non-directory or symbolic-link temporary path: ${path}`);
	}
}

class OwnershipError extends Error {
	constructor(directory: string, reason: string) {
		super(`Session temporary-directory ownership is unverified (${reason}): ${directory}`);
	}
}

async function checkOwnership(directory: string, sessionId: string): Promise<void> {
	const marker = join(directory, OWNERSHIP_FILE);
	const markerFailure = (error: unknown) => new OwnershipError(directory,
		(error as NodeJS.ErrnoException).code === "ENOENT" ? "marker missing" : "marker inaccessible");
	const stats = await lstat(marker).catch((error) => { throw markerFailure(error); });
	if (!stats.isFile() || stats.isSymbolicLink() || stats.size > 1024) {
		throw new OwnershipError(directory, "invalid marker file");
	}
	const contents = await readFile(marker, "utf8").catch((error) => { throw markerFailure(error); });
	let owner;
	try {
		owner = JSON.parse(contents);
	} catch {
		throw new OwnershipError(directory, "invalid marker JSON");
	}
	if (owner?.extension !== "pi-cleanup-agent-tmp" || owner.version !== 1 || owner.sessionId !== sessionId) {
		throw new OwnershipError(directory, "marker does not match this session");
	}
}

async function ensureSessionTmp(cwd: string, sessionId: string): Promise<string> {
	const { paths, directory } = sessionTmpPaths(cwd, sessionId);
	for (const path of paths) {
		let created = false;
		try {
			await mkdir(path, { mode: 0o700 });
			created = true;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
		await checkDirectory(path);
		if (path === directory && created) {
			await writeFile(join(path, OWNERSHIP_FILE), JSON.stringify({
				extension: "pi-cleanup-agent-tmp", version: 1, sessionId,
			}) + "\n", { flag: "wx", mode: 0o600 });
		}
	}
	await checkOwnership(directory, sessionId);
	return directory;
}

export async function cleanAgentTmp(cwd: string, sessionId: string): Promise<void> {
	try {
		const { paths, directory } = sessionTmpPaths(cwd, sessionId);
		for (const path of paths) await checkDirectory(path);
		await checkOwnership(directory, sessionId);
		await rm(directory, { recursive: true, force: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		console.error("[cleanup-agent-tmp] Session cleanup skipped:", error);
	}
}

export default function (pi: ExtensionAPI) {
	pi.on("before_agent_start", async (event, ctx) => {
		const sessionId = ctx.sessionManager.getSessionId();
		let guidance: string;
		try {
			const directory = await ensureSessionTmp(ctx.cwd, sessionId);
			guidance = "## Session temporary files\n" +
				`- Your session ID is ${sessionId}. Save temporary files, scratch scripts, and intermediate outputs under ${JSON.stringify(directory)}.\n` +
				`- Only the extension may create the session directory and ${OWNERSHIP_FILE}. Before the first scratch write in a turn, check that the directory and marker still exist. Create subfolders one level at a time; don't use \`mkdir -p\` or a tool that would recreate the managed directory if it is missing. If either is missing, leave the managed path alone and use a fresh private OS temporary directory only if needed; remove it yourself when done.\n` +
				"- Each agent and subagent uses its own session ID and its own session directory. Subagents must not reuse the parent agent's temporary directory.\n" +
				"- The extension removes only your session directory on graceful quit. Keep deliverables and files needed after this session in an explicitly chosen persistent location.\n" +
				"- Leave other session directories and legacy shared temporary files untouched. This session directory is temporary storage, not a durable cache.\n";
		} catch (error) {
			if (!(error instanceof OwnershipError)) throw error;
			console.warn(`[cleanup-agent-tmp] Scratch unavailable: ${error.message}`);
			guidance = "## Session temporary files\n" +
				"- Managed scratch is unavailable: the extension could not verify ownership. Do not write to, recreate, or repair the managed directory, even if a previous turn supplied its path.\n" +
				"- If scratch is needed, create a fresh private OS temporary directory (for example with `mktemp -d`), and remove only that directory when done. The extension does not clean it up.\n";
		}
		if (event.systemPromptOptions) {
			event.systemPromptOptions.sections.session_tmp = guidance;
			return;
		}
		return { systemPrompt: `${event.systemPrompt}\n\n${guidance}` };
	});

	pi.on("session_shutdown", async (event, ctx) => {
		if (event.reason !== "quit") return;
		await cleanAgentTmp(ctx.cwd, ctx.sessionManager?.getSessionId());
	});
}
