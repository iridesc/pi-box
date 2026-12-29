// 票 #689：blob 工具（blob_put / blob_cp / blob_list）集成测试。
//
// 覆盖（逐条对应 issue 的 AC-6）：
// - put 成功返回 blob://<uuid>（内容、size / sha256 正确）；
// - put 路径越界被拒（绝对路径、.. 逃逸）；
// - cp 成功内容一致（返回 size / sha256）；
// - cp 目标已存在默认报错，overwrite:true 覆盖；
// - cp 不存在的 id 报「找不到该 blob」；
// - list 默认当前会话、传 conversationId 列别会话（只含 id/name/size/kind/createdAt）。
//
// AC-7：不触碰 subagent-extension.mjs——本文件只测工具 execute 路径。
import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createIsolatedTestEnv } from "./helpers/isolated-env.mjs";

// 票 #102：先隔离 env 再动态 import（paths.mjs 在 import 时固化常量）。
const root = createIsolatedTestEnv("pi-boxd-blob-tools-test-");

const { initProvider } = await import("../src/model.mjs");
await initProvider();
const { createHarness } = await import("../src/harness.mjs");
const { harness, context, mcpBridge } = await createHarness();
const { BlobExtension, BLOB_TOOL_NAMES } = await import("../src/blob-tools.mjs");
const { readBlob, listBlobs } = await import("../src/blob.mjs");

test.after(async () => {
  await harness.close(context).catch(() => {});
  await mcpBridge.close().catch(() => {});
  await rm(root, { recursive: true, force: true });
});

// ── AC-1：独立扩展装配（三个工具都在，不挂在 pi-box 主扩展上）─────────

test("AC-1：BlobExtension 是独立扩展，含且仅含三个 blob 工具", () => {
  assert.notEqual(BlobExtension.name, "pi-box");
  assert.deepEqual(
    BlobExtension.tools.map((item) => item.name).sort(),
    [...BLOB_TOOL_NAMES].sort(),
  );
});

const tool = (name) => {
  const found = BlobExtension.tools.find((item) => item.name === name);
  assert.ok(found, `工具 ${name} 应存在于 BlobExtension`);
  return found;
};

// 每个用例一个自己的 cwd（互不干扰），并模拟一次工具调用。
// 注意：这里不能有顶层 await——node:test 会在顶层 await 处先跑已注册的测试，
// 打乱 after hook 时序（test.after 里的 harness.close 会提前关会话）。
// cwdRoot 的父目录由 freshCwd 的 mkdir recursive 一并创建。
const cwdRoot = join(root, "cwds");
let cwdSeq = 0;
async function freshCwd() {
  const dir = join(cwdRoot, `cwd-${cwdSeq++}`);
  await mkdir(dir, { recursive: true });
  return dir;
}

function apiFor(conversationId, cwd, meta = null) {
  return {
    conversationId,
    env: { cwd },
    snapshot: async () => meta,
  };
}

const textOf = (result) => (result?.output ?? []).map((part) => part.text ?? "").join("");

// ── blob_put（AC-2 / AC-6）────────────────────────────────────────

test("AC-6：put 成功返回 blob://<uuid>，内容 / size / sha256 正确", async () => {
  const cwd = await freshCwd();
  const content = Buffer.from("blob_put 验收文本");
  await writeFile(join(cwd, "artifact.txt"), content);

  const result = await tool("blob_put").execute({ path: "artifact.txt" }, apiFor("conv-put-1", cwd), {});
  const details = result.details;
  assert.match(details.ref, /^blob:\/\/[0-9a-f-]{36}$/);
  assert.equal(details.size, content.length);
  assert.equal(details.sha256, createHash("sha256").update(content).digest("hex"));
  assert.equal(details.name, "artifact.txt");
  // 内容真的落进存储层，且索引在当前会话名下。
  assert.equal((await readBlob(details.ref)).equals(content), true);
  assert.deepEqual((await listBlobs("conv-put-1")).map((item) => item.id), [details.id]);
});

test("AC-6：put 路径越界被拒（绝对路径 / .. 逃逸 / 子目录穿越）", async () => {
  const cwd = await freshCwd();
  await writeFile(join(cwd, "ok.txt"), "ok");
  for (const bad of ["/etc/passwd", "../escape.txt", "a/../../escape.txt"]) {
    await assert.rejects(
      tool("blob_put").execute({ path: bad }, apiFor("conv-put-2", cwd), {}),
      /must not contain \.\.|Only project-relative paths/,
      `应拒绝：${bad}`,
    );
  }
  // 被拒的调用不应产生任何 blob。
  assert.deepEqual(await listBlobs("conv-put-2"), []);
});

test("AC-6：put 文件不存在给出明确错误", async () => {
  const cwd = await freshCwd();
  await assert.rejects(
    tool("blob_put").execute({ path: "missing.txt" }, apiFor("conv-put-3", cwd), {}),
    /File not found: missing\.txt/,
  );
});

// ── blob_cp（AC-2 / AC-6）────────────────────────────────────────

test("AC-6：cp 成功内容一致，返回 size / sha256", async () => {
  const cwd = await freshCwd();
  const content = Buffer.from("cp 出来的内容");
  await writeFile(join(cwd, "src.txt"), content);
  const { details } = await tool("blob_put").execute({ path: "src.txt" }, apiFor("conv-cp-1", cwd), {});

  await mkdir(join(cwd, "out"), { recursive: true });
  const result = await tool("blob_cp").execute(
    { ref: details.ref, to: "out/copied.txt" },
    apiFor("conv-cp-1", cwd),
    {},
  );
  assert.equal((await readFile(join(cwd, "out/copied.txt"))).equals(content), true);
  assert.equal(result.details.size, content.length);
  assert.equal(result.details.sha256, createHash("sha256").update(content).digest("hex"));

  // ref 也接受裸 uuid。
  const result2 = await tool("blob_cp").execute(
    { ref: details.id, to: "copied-bare.txt" },
    apiFor("conv-cp-1", cwd),
    {},
  );
  assert.equal((await readFile(join(cwd, "copied-bare.txt"))).equals(content), true);
  assert.equal(result2.details.id, details.id);
});

test("AC-6：cp 目标已存在默认报错；overwrite:true 才覆盖", async () => {
  const cwd = await freshCwd();
  await writeFile(join(cwd, "src.txt"), "new content");
  const { details } = await tool("blob_put").execute({ path: "src.txt" }, apiFor("conv-cp-2", cwd), {});
  await writeFile(join(cwd, "target.txt"), "old content");

  await assert.rejects(
    tool("blob_cp").execute({ ref: details.ref, to: "target.txt" }, apiFor("conv-cp-2", cwd), {}),
    /Target already exists: target\.txt/,
  );
  assert.equal((await readFile(join(cwd, "target.txt"), "utf8")), "old content");

  await tool("blob_cp").execute(
    { ref: details.ref, to: "target.txt", overwrite: true },
    apiFor("conv-cp-2", cwd),
    {},
  );
  assert.equal((await readFile(join(cwd, "target.txt"), "utf8")), "new content");
});

test("AC-6：cp 目标路径越界被拒", async () => {
  const cwd = await freshCwd();
  await writeFile(join(cwd, "src.txt"), "x");
  const { details } = await tool("blob_put").execute({ path: "src.txt" }, apiFor("conv-cp-3", cwd), {});
  await assert.rejects(
    tool("blob_cp").execute({ ref: details.ref, to: "../escaped.txt" }, apiFor("conv-cp-3", cwd), {}),
    /must not contain \.\./,
  );
});

test("AC-6：cp 不存在的 id 报「找不到该 blob」", async () => {
  const cwd = await freshCwd();
  await assert.rejects(
    tool("blob_cp").execute(
      { ref: `blob://${randomUUID()}`, to: "whatever.txt" },
      apiFor("conv-cp-4", cwd),
      {},
    ),
    /Blob not found/,
  );
});

// ── blob_list（AC-2 / AC-6）──────────────────────────────────────

test("AC-6：list 默认当前会话；传 conversationId 列别会话", async () => {
  const cwdA = await freshCwd();
  const cwdB = await freshCwd();
  await writeFile(join(cwdA, "a.txt"), "from A");
  await writeFile(join(cwdB, "b.txt"), "from B");
  const putA = await tool("blob_put").execute({ path: "a.txt" }, apiFor("conv-list-A", cwdA), {});
  const putB = await tool("blob_put").execute({ path: "b.txt" }, apiFor("conv-list-B", cwdB), {});

  const mine = await tool("blob_list").execute({}, apiFor("conv-list-A", cwdA), {});
  assert.deepEqual(mine.details.blobs.map((item) => item.id), [putA.details.id]);

  const theirs = await tool("blob_list").execute(
    { conversationId: "conv-list-B" },
    apiFor("conv-list-A", cwdA),
    {},
  );
  assert.deepEqual(theirs.details.blobs.map((item) => item.id), [putB.details.id]);

  // 元信息只含约定字段（id、name、size、kind、createdAt），不带 sha256/mime 等内部字段。
  assert.deepEqual(Object.keys(theirs.details.blobs[0]).sort(), [
    "createdAt",
    "id",
    "kind",
    "name",
    "size",
  ]);
});

test("AC-6：list 空会话返回空列表而不是报错", async () => {
  const cwd = await freshCwd();
  const result = await tool("blob_list").execute({}, apiFor("conv-list-empty", cwd), {});
  assert.deepEqual(result.details.blobs, []);
  assert.match(textOf(result), /还没有任何 blob/);
});

// ── AC-4：没有 blob_get ──────────────────────────────────────────

test("AC-4：不新增 blob_get", () => {
  assert.equal(
    BlobExtension.tools.some((item) => item.name === "blob_get"),
    false,
  );
});

// ── AC-5：description 写明使用约定（引导）────────────────────────

test("AC-5：三个工具的 description 都写明使用约定", () => {
  for (const name of BLOB_TOOL_NAMES) {
    const description = tool(name).description ?? "";
    assert.match(description, /用户会看到的/, `${name} 的 description 应写明使用约定`);
    assert.match(description, /引导/, `${name} 的 description 应注明是引导`);
  }
});