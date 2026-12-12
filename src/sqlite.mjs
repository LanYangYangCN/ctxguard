/**
 * node:sqlite 能力探针 —— 纯叶子模块（不 import 任何内部模块）。
 *
 * 为什么不用静态 `import { DatabaseSync } from 'node:sqlite'`：
 *
 *   `node:sqlite` 在 Node **22.5.0** 引入，但直到 **22.13.0 / 23.4.0**
 *   才不再需要 `--experimental-sqlite` 标志（nodejs/node#55854）。
 *   也就是说 22.5.0 – 22.12.x 这段区间里，静态 import 会直接抛
 *   `ERR_UNKNOWN_BUILTIN_MODULE`，报错信息里**完全没提"换个 Node 版本"**，
 *   用户只能自己去查兼容性表。
 *
 *   所以这里改成**运行时能力探针**：缺失时抛出带明确版本号和修复动作的
 *   错误，而不是让用户在 import 阶段看一个天书般的模块解析错误。
 *
 * 探针优于版本算术：
 *   - `process.getBuiltinModule()` 自 22.3.0 存在，能拿到「本进程真的能不能用」；
 *   - 23.0 – 23.3 与 22.5 – 22.12 一样需要标志，版本号判断容易漏；
 *   - 裁剪版发行版可能根本没编进 sqlite —— 版本号看着对，模块却不存在。
 */

export const SQLITE_MIN_NODE = '22.13.0';

/** 默认探针：问运行时要 node:sqlite，拿不到就返回 null。 */
function defaultProbe() {
  if (typeof process.getBuiltinModule !== 'function') return null;
  try {
    // getBuiltinModule 对「未知」或「未解锁（缺 --experimental-sqlite）」的内置模块返回 undefined，
    // 不抛异常——这正是我们要的：区分"没有"和"有但被锁住"其实没必要，都缺。
    return process.getBuiltinModule('node:sqlite') ?? null;
  } catch {
    return null;
  }
}

/**
 * 解析出 node:sqlite 的 DatabaseSync 构造器。
 *
 * @param {() => any} [probe] 可注入的探针，测试用；默认走 process.getBuiltinModule
 * @returns {Function} DatabaseSync 构造器
 * @throws {Error} 内置模块不可用时抛出，消息里给出最低版本号与修复动作
 */
export function resolveDatabaseSync(probe = defaultProbe) {
  let mod = null;
  try {
    mod = probe();
  } catch {
    mod = null;
  }
  if (!mod || typeof mod.DatabaseSync !== 'function') {
    throw new Error(
      `ctxguard 需要 Node.js ≥ ${SQLITE_MIN_NODE}：` +
      `内置 node:sqlite 自 22.13.0 / 23.4.0 起才不再需要 --experimental-sqlite 标志。` +
      `当前运行时 Node.js ${process.versions.node}，无法加载 node:sqlite。` +
      `请升级 Node.js 后重试（临时方案：node --experimental-sqlite <脚本>，但 ≥ ${SQLITE_MIN_NODE} 无需该标志）。`
    );
  }
  return mod.DatabaseSync;
}

/**
 * 当前运行时是否可用 node:sqlite（不抛异常）。
 *
 * @returns {boolean}
 */
export function sqliteAvailable() {
  try {
    return typeof resolveDatabaseSync() === 'function';
  } catch {
    return false;
  }
}
