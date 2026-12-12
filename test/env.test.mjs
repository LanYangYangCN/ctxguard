import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { resolveDatabaseSync, sqliteAvailable, SQLITE_MIN_NODE } from '../src/sqlite.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
const README = readFileSync(join(ROOT, 'README.md'), 'utf8');

/**
 * 回归护栏：ctxguard 曾把 engines.node 声明成 ">=22.5.0"，
 * 但 node:sqlite 在 22.5 – 22.12 上仍需 --experimental-sqlite，
 * 静态 import 会直接 ERR_UNKNOWN_BUILTIN_MODULE —— 声明的区间里有一段根本跑不起来。
 * 这类 bug 不会在当前机器（22.23）上复现，只能靠断言把版本下限钉死。
 */

test('env: engines.node 下限必须是 node:sqlite 免标志的真实下限', () => {
  assert.equal(pkg.engines.node, `>=${SQLITE_MIN_NODE}`);
  // 22.13.0 是免标志的第一版；22.5.0 是引入版本，两者不是一回事
  assert.equal(SQLITE_MIN_NODE, '22.13.0');
});

test('env: README 里出现的 Node 版本声明必须与 engines 一致', () => {
  // 两处具体锚点：抬头一行 + 依赖表一行。用精确锚点而不是宽松正则，
  // 免得说明段落里"22.5.0 是引入版本"这类**正确的**历史陈述被误判成漂移。
  const anchors = [
    '**零依赖**（只用 Node.js 标准库）· **MIT** · Node.js ≥ 22.13',
    '| Node.js | ≥ 22.13（需要内置 `node:sqlite`） |',
  ];
  for (const a of anchors) {
    assert.ok(README.includes(a), `README 缺少版本声明锚点：${a}`);
  }

  // 旧的下限不应再以"声明"形式出现（说明段落里的历史陈述不算）
  const stale = ['Node.js ≥ 22.5', '| Node.js | ≥ 22.5', 'Node.js >= 22.5'];
  for (const s of stale) {
    assert.ok(!README.includes(s), `README 仍残留旧下限声明：${s}`);
  }
  assert.ok(!/22\.5[^\n]*≥\s*22\.5/.test(README), 'README 仍把 22.5 当作可用下限');
});

test('env: 当前运行时能拿到 node:sqlite', () => {
  assert.equal(sqliteAvailable(), true);
  assert.equal(typeof resolveDatabaseSync(), 'function');
});

test('env: 能力探针在模块缺失时给出可执行的错误（而不是模块解析错误）', () => {
  assert.throws(
    () => resolveDatabaseSync(() => undefined),
    (err) => {
      assert.match(err.message, /22\.13/, '错误消息要给出最低版本号');
      assert.match(err.message, /node:sqlite/, '错误消息要点名缺失的内置模块');
      assert.match(err.message, new RegExp(process.versions.node), '错误消息要带上当前版本号');
      assert.ok(!/ERR_UNKNOWN_BUILTIN_MODULE/.test(err.message), '不能把原始模块解析错误抛给用户');
      return true;
    }
  );
});

test('env: 探针自身抛异常时按"缺失"处理，不外泄原始异常', () => {
  assert.throws(
    () =>
      resolveDatabaseSync(() => {
        throw new Error('boom');
      }),
    /22\.13/
  );
});

test('env: 探针拿到模块但没有 DatabaseSync 时同样按"缺失"处理', () => {
  assert.throws(() => resolveDatabaseSync(() => ({})), /22\.13/);
});
