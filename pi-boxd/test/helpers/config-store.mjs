// 配置文档存储的测试引导（票 #528）：不需要完整 Harness，
// 用 pi-durable 的 createSession + MemoryStorage 绑一个独立 Session 即可——
// 配置文档的读写语义（snapshot/commit 原子性）与生产同一条代码路径。
//
// 用法：在任何 src 模块的动态 import 之后、调用配置 API 之前调用一次。
// 生产路径（createHarness）会绑定真实 Harness；测试里模块级绑定用它替代。
import { createSession, MemoryStorage } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { bindConfigDocs } from "../../src/config-docs.mjs";

export function bindTestConfigDocs() {
  const session = createSession(new MemoryStorage());
  bindConfigDocs({ harness: session, context: BACKGROUND_CONTEXT });
  return session;
}