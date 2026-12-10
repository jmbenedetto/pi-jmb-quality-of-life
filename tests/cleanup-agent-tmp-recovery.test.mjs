import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import cleanupExtension from "../extensions/cleanup-agent-tmp.ts";

const markerName = ".pi-session-tmp.json";

function extension() {
	const handlers = new Map();
	cleanupExtension({ on: (event, handler) => handlers.set(event, handler) });
	return {
		before: ctx => handlers.get("before_agent_start")({ systemPrompt: "Base" }, ctx),
		quit: ctx => handlers.get("session_shutdown")({ reason: "quit" }, ctx),
	};
}

async function fixture() {
	const cwd = await mkdtemp(join(tmpdir(), "recovery-test-"));
	const root = join(cwd, ".agents", "tmp");
	const original = join(root, "same-session");
	await mkdir(original, { recursive: true });
	await writeFile(join(original, "evidence.txt"), "retained evidence");
	const ctx = { cwd, sessionManager: { getSessionId: () => "same-session" } };
	return { cwd, root, original, ctx };
}

async function recoveredDirectory(root, prompt) {
	const candidates = (await readdir(root)).filter(name => name !== "same-session");
	const selected = candidates.filter(name => prompt.systemPrompt.includes(join(root, name)));
	assert.equal(selected.length, 1, "guidance must identify one actual newly allocated directory");
	return join(root, selected[0]);
}

// Break caught: retrying or stamping the unmarked deterministic directory instead of allocating separately.
test("unmarked restored evidence gets a separate verified scratch directory", async () => {
	const { root, original, ctx } = await fixture();
	const prompt = await extension().before(ctx);
	const recovered = await recoveredDirectory(root, prompt);
	assert.notEqual(recovered, original);
	assert.deepEqual(JSON.parse(await readFile(join(recovered, markerName), "utf8")), {
		extension: "pi-cleanup-agent-tmp", version: 1, sessionId: "same-session",
	});
	assert.equal(await readFile(join(original, "evidence.txt"), "utf8"), "retained evidence");
	await assert.rejects(lstat(join(original, markerName)), { code: "ENOENT" });
});

// Break caught: allocating a new generation on every model request or cleaning the deterministic path.
test("repeated turns reuse the recovery and quit removes only that allocation", async () => {
	const { root, original, ctx } = await fixture();
	const ext = extension();
	const first = await recoveredDirectory(root, await ext.before(ctx));
	await writeFile(join(first, "scratch.txt"), "active scratch");
	const second = await recoveredDirectory(root, await ext.before(ctx));
	assert.equal(second, first);
	assert.equal(await readFile(join(second, "scratch.txt"), "utf8"), "active scratch");
	await ext.quit(ctx);
	await ext.quit(ctx);
	assert.deepEqual(await readdir(root), ["same-session"]);
	assert.equal(await readFile(join(original, "evidence.txt"), "utf8"), "retained evidence");
});

// Break caught: cached paths being trusted after their marker disappeared.
test("marker loss during an active session preserves old scratch and rotates safely", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "recovery-test-"));
	const root = join(cwd, ".agents", "tmp");
	const original = join(root, "same-session");
	const ctx = { cwd, sessionManager: { getSessionId: () => "same-session" } };
	const ext = extension();
	await ext.before(ctx);
	await writeFile(join(original, "evidence.txt"), "retained active evidence");
	await rename(join(original, markerName), join(cwd, "saved-marker.json"));
	const recovered = await recoveredDirectory(root, await ext.before(ctx));
	await ext.quit(ctx);
	await assert.rejects(lstat(recovered), { code: "ENOENT" });
	await assert.rejects(lstat(join(original, markerName)), { code: "ENOENT" });
	assert.equal(await readFile(join(original, "evidence.txt"), "utf8"), "retained active evidence");
});

// Break caught: scanning/adopting older generations when a different runtime resumes the same logical ID.
test("a resumed runtime preserves earlier recovery generations and owns only its new one", async () => {
	const { root, original, ctx } = await fixture();
	const first = await recoveredDirectory(root, await extension().before(ctx));
	await writeFile(join(first, "keep.txt"), "previous runtime");
	const resumed = extension();
	const next = await recoveredDirectory(root, await resumed.before(ctx));
	assert.notEqual(next, first);
	await resumed.quit(ctx);
	assert.equal(await readFile(join(first, "keep.txt"), "utf8"), "previous runtime");
	assert.equal(await readFile(join(original, "evidence.txt"), "utf8"), "retained evidence");
	await assert.rejects(lstat(next), { code: "ENOENT" });
});

// Break caught: concurrent initialization racing before marker creation or allocating multiple paths per turn.
test("concurrent initialization in one runtime shares a single completed allocation", async () => {
	const { root, ctx } = await fixture();
	const ext = extension();
	const prompts = await Promise.all(Array.from({ length: 8 }, () => ext.before(ctx)));
	const paths = await Promise.all(prompts.map(prompt => recoveredDirectory(root, prompt)));
	assert.equal(new Set(paths).size, 1);
	assert.equal((await readdir(root)).length, 2);
	await ext.quit(ctx);
	assert.deepEqual(await readdir(root), ["same-session"]);
});

// Break caught: reconstructing a deletable path during shutdown rather than tracking an actual allocation.
test("quit without a run never cleans another runtime's even-valid scratch", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "recovery-test-"));
	const ctx = { cwd, sessionManager: { getSessionId: () => "same-session" } };
	const owner = extension();
	await owner.before(ctx);
	const own = join(cwd, ".agents", "tmp", "same-session");
	await writeFile(join(own, "keep.txt"), "still active elsewhere");
	await extension().quit(ctx);
	assert.equal(await readFile(join(own, "keep.txt"), "utf8"), "still active elsewhere");
	await owner.quit(ctx);
});

// Break caught: a replaced marker authorizing deletion of invalidated recovery scratch.
test("a corrupted recovery marker prevents its cleanup and is never rewritten", async (t) => {
	t.mock.method(console, "error", () => {});
	const { root, original, ctx } = await fixture();
	const ext = extension();
	const recovered = await recoveredDirectory(root, await ext.before(ctx));
	await writeFile(join(recovered, "keep.txt"), "preserve generation");
	await writeFile(join(recovered, markerName), "invalid marker");
	await ext.quit(ctx);
	assert.equal(await readFile(join(recovered, "keep.txt"), "utf8"), "preserve generation");
	assert.equal(await readFile(join(recovered, markerName), "utf8"), "invalid marker");
	assert.equal(await readFile(join(original, "evidence.txt"), "utf8"), "retained evidence");
});

// Break caught: recovery bypassing the existing symlink boundaries.
test("a symlinked recovery directory fails closed without removing its target", async (t) => {
	t.mock.method(console, "error", () => {});
	const { cwd, root, ctx } = await fixture();
	const ext = extension();
	const recovered = await recoveredDirectory(root, await ext.before(ctx));
	await rename(recovered, join(cwd, "retained-generation"));
	const target = join(cwd, "unrelated");
	await mkdir(target);
	await writeFile(join(target, "keep.txt"), "unrelated data");
	await symlink(target, recovered);
	await assert.rejects(ext.before(ctx), /symbolic-link/);
	await ext.quit(ctx);
	assert.equal(await readFile(join(target, "keep.txt"), "utf8"), "unrelated data");
	assert.ok((await lstat(recovered)).isSymbolicLink());
});
