/**
 * 操作豁免（exemptTools / exemptCommandPrefixes）的单元与集成测试。
 *
 * 零依赖：只用 Node 内置的 node:test / node:assert。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { apply, isPersistent } from '../lib/index.js';

/** 假 ctx：只收集监听器，软探测一律返回 undefined。 */
function makeCtx(services = {}) {
  const handlers = {};
  const ctx = {
    on(event, fn) {
      handlers[event] = fn;
    },
    get(name) {
      return services[name];
    },
  };
  return { ctx, handlers };
}

/** 按配置挂载插件，返回可驱动钩子的辅助函数。 */
function mount(config) {
  const { ctx, handlers } = makeCtx();
  apply(ctx, config);
  const agent = { id: 'fake-agent' };
  const nextAllow = async () => ({ kind: 'accept' });
  const execFor = (toolName, command) => ({
    name: toolName,
    agent,
    arguments: command === undefined ? {} : { command },
  });
  return {
    agent,
    handlers,
    pre: async (toolName, command) => handlers['tools/pre-execute'](execFor(toolName, command), nextAllow),
    post: async (toolName, command) => {
      const out = await handlers['tools/post-execute'](execFor(toolName, command), {}, nextAllow);
      return out?.additionalContexts?.[0]?.content?.[0]?.text;
    },
  };
}

const cmdExec = (command) => ({ arguments: { command } });

// ---------------------------------------------------------------------------
// isPersistent：默认行为不变
// ---------------------------------------------------------------------------

test('默认（不传 options）行为不变', () => {
  assert.equal(isPersistent('write'), true);
  assert.equal(isPersistent('read'), false);
  assert.equal(isPersistent('pwsh', cmdExec('git status')), true);
  assert.equal(isPersistent('pwsh', cmdExec('gitk --all')), true);
  assert.equal(isPersistent('pwsh', cmdExec('Get-ChildItem')), false);
});

test('isPersistent 传入空豁免数组等价于默认行为', () => {
  const options = { exemptTools: [], exemptCommandPrefixes: [] };
  assert.equal(isPersistent('write', undefined, options), true);
  assert.equal(isPersistent('pwsh', cmdExec('git status'), options), true);
  assert.equal(isPersistent('read', undefined, options), false);
});

// ---------------------------------------------------------------------------
// exemptTools
// ---------------------------------------------------------------------------

test('exemptTools 按工具名精确匹配', () => {
  const options = { exemptTools: ['write', 'custom-push', 'pwsh'] };
  assert.equal(isPersistent('write', undefined, options), false);
  assert.equal(isPersistent('edit', undefined, options), true, '未列出的工具仍计数');
  assert.equal(isPersistent('custom-push', undefined, options), false, '可豁免后缀兜底判定的工具');
  assert.equal(isPersistent('other-push', undefined, options), true);
  assert.equal(isPersistent('Write', undefined, options), true, '工具名匹配大小写敏感');
  assert.equal(
    isPersistent('pwsh', cmdExec('Remove-Item -Recurse x'), options),
    false,
    '按工具名豁免时覆盖命令内容判定',
  );
});

test('exemptTools 优先于 include 范围', () => {
  // include 仅匹配 write/edit，但 write 被豁免后不应计数。
  const gate = mount({ freeLimit: 0, hardLimit: 1, include: ['write', 'edit'], exemptTools: ['write'] });
  return (async () => {
    for (let i = 0; i < 5; i++) {
      assert.equal((await gate.pre('write'))?.kind, 'accept');
      assert.equal(await gate.post('write'), undefined);
    }
    assert.equal((await gate.pre('edit'))?.kind, 'ask', '未豁免的 edit 仍受 hardLimit 约束');
  })();
});

// ---------------------------------------------------------------------------
// exemptCommandPrefixes：边界匹配
// ---------------------------------------------------------------------------

test('普通命令命中前缀：前缀后是结尾或空白', () => {
  const options = { exemptCommandPrefixes: ['git'] };
  for (const command of [
    'git status',
    '  git status', // 先 trim
    'git', // 结尾
    'git\tstatus', // 空白
    'git status --porcelain=v1',
  ]) {
    assert.equal(isPersistent('pwsh', cmdExec(command), options), false, `command=${JSON.stringify(command)}`);
  }
  // 前缀不在开头不命中
  assert.equal(isPersistent('pwsh', cmdExec('echo git status'), options), true);
});

test('命中前缀但含命令分隔/执行/重定向/子表达式片段的命令不豁免', () => {
  const options = { exemptCommandPrefixes: ['git'] };
  for (const command of [
    'git status; Remove-Item x', // ;
    'git status && Remove-Item x', // &&
    'git status || Remove-Item x', // ||
    'git status | Remove-Item x', // |
    'git status & Remove-Item x', // &
    'git\nstatus', // 换行
    'git status\nRemove-Item x', // 换行
    'git status\r\nRemove-Item x', // CRLF
    'git status > out.txt', // 重定向
    'git status >> out.txt',
    'git status < in.txt',
    'git>out.txt',
    'git status `whoami`', // 反引号
    'git status $(Remove-Item x)', // 子表达式
    'git status (Remove-Item x)', // 圆括号子表达式
    'git status { Remove-Item x }', // 花括号脚本块
    'git status;', // 尾部命令分隔符同样保守拒绝
    'git log --grep="a|b"', // 引号内的片段同样保守拒绝
  ]) {
    assert.equal(isPersistent('pwsh', cmdExec(command), options), true, `command=${JSON.stringify(command)}`);
  }
});

test('前缀后紧跟命令名字符时不命中（git 不匹配 gitk / git-foo / git_status）', () => {
  const options = { exemptCommandPrefixes: ['git'] };
  for (const command of ['gitk --all', 'git-foo', 'git_status', 'git2 status', 'git.exe status', 'xgit status']) {
    assert.equal(isPersistent('pwsh', cmdExec(command), options), true, `command=${JSON.stringify(command)}`);
  }
});

test('多词前缀同样要求边界，链式命令不豁免', () => {
  const options = { exemptCommandPrefixes: ['git status'] };
  assert.equal(isPersistent('pwsh', cmdExec('git status'), options), false);
  assert.equal(isPersistent('pwsh', cmdExec('  git status -s'), options), false);
  assert.equal(isPersistent('pwsh', cmdExec('git statusx'), options), true);
  assert.equal(isPersistent('pwsh', cmdExec('git status; Write-Output ok'), options), true);
  assert.equal(isPersistent('pwsh', cmdExec('git status && Write-Output ok'), options), true);
});

test('命令前缀匹配大小写不敏感', () => {
  assert.equal(isPersistent('pwsh', cmdExec('GIT status'), { exemptCommandPrefixes: ['git'] }), false);
  assert.equal(isPersistent('pwsh', cmdExec('get-childitem -Force'), { exemptCommandPrefixes: ['Get-ChildItem'] }), false);
});

test('命令前缀只作用于命令类工具', () => {
  const options = { exemptCommandPrefixes: ['git'] };
  assert.equal(isPersistent('write', cmdExec('git status'), options), true, 'write 不受命令前缀影响');
  assert.equal(isPersistent('apply-patch', cmdExec('git status'), options), true);
  assert.equal(isPersistent('custom-push', cmdExec('git status'), options), true);
  // 命令类工具全部生效
  for (const tool of ['pwsh', 'pwsh-persistent', 'bash', 'bash-persistent', 'terminal', 'exec']) {
    assert.equal(isPersistent(tool, cmdExec('git status'), options), false, `tool=${tool}`);
  }
});

test('命令缺失、非字符串或空白时不被前缀豁免', () => {
  const options = { exemptCommandPrefixes: ['git'] };
  assert.equal(isPersistent('pwsh', undefined, options), true);
  assert.equal(isPersistent('pwsh', { arguments: {} }, options), true);
  assert.equal(isPersistent('pwsh', { arguments: { command: 42 } }, options), true);
  assert.equal(isPersistent('pwsh', { arguments: { command: '   ' } }, options), true);
  assert.equal(isPersistent('pwsh', { arguments: { command: null } }, options), true);
});

test('exemptTools 与 exemptCommandPrefixes 可同时使用', () => {
  const options = { exemptTools: ['apply-patch'], exemptCommandPrefixes: ['git'] };
  assert.equal(isPersistent('apply-patch', undefined, options), false);
  assert.equal(isPersistent('pwsh', cmdExec('git log -1'), options), false);
  assert.equal(isPersistent('pwsh', cmdExec('gitk'), options), true);
  assert.equal(isPersistent('edit', undefined, options), true);
});

// ---------------------------------------------------------------------------
// 配置校验
// ---------------------------------------------------------------------------

test('合法的豁免配置被接受（含 trim、去重）', () => {
  const { ctx } = makeCtx();
  assert.doesNotThrow(() => apply(ctx, {}));
  assert.doesNotThrow(() => apply(ctx, { exemptTools: [], exemptCommandPrefixes: [] }));
  assert.doesNotThrow(() =>
    apply(ctx, {
      exemptTools: [' write ', 'write', 'edit'],
      exemptCommandPrefixes: [' git ', 'git', 'GIT', 'git status'],
    }),
  );
});

test('非法 exemptTools 配置被拒绝', () => {
  const { ctx } = makeCtx();
  assert.throws(() => apply(ctx, { exemptTools: 'write' }), /exemptTools 必须是字符串数组/);
  assert.throws(() => apply(ctx, { exemptTools: null }), /exemptTools 必须是字符串数组/);
  assert.throws(() => apply(ctx, { exemptTools: 123 }), /exemptTools 必须是字符串数组/);
  assert.throws(() => apply(ctx, { exemptTools: {} }), /exemptTools 必须是字符串数组/);
  assert.throws(() => apply(ctx, { exemptTools: [123] }), /exemptTools\[0\] 必须是字符串/);
  assert.throws(() => apply(ctx, { exemptTools: ['write', null] }), /exemptTools\[1\] 必须是字符串/);
  assert.throws(() => apply(ctx, { exemptTools: [''] }), /exemptTools\[0\] trim 后不能为空/);
  assert.throws(() => apply(ctx, { exemptTools: ['   '] }), /exemptTools\[0\] trim 后不能为空/);
  assert.throws(() => apply(ctx, { exemptTools: ['write\n'] }), /exemptTools\[0\] 不能包含换行/);
  assert.throws(() => apply(ctx, { exemptTools: ['write\r'] }), /exemptTools\[0\] 不能包含换行/);
});

test('非法 exemptCommandPrefixes 配置被拒绝', () => {
  const { ctx } = makeCtx();
  assert.throws(() => apply(ctx, { exemptCommandPrefixes: 'git' }), /exemptCommandPrefixes 必须是字符串数组/);
  assert.throws(() => apply(ctx, { exemptCommandPrefixes: null }), /exemptCommandPrefixes 必须是字符串数组/);
  assert.throws(() => apply(ctx, { exemptCommandPrefixes: 1 }), /exemptCommandPrefixes 必须是字符串数组/);
  assert.throws(() => apply(ctx, { exemptCommandPrefixes: [42] }), /exemptCommandPrefixes\[0\] 必须是字符串/);
  assert.throws(() => apply(ctx, { exemptCommandPrefixes: ['git', {}] }), /exemptCommandPrefixes\[1\] 必须是字符串/);
  assert.throws(() => apply(ctx, { exemptCommandPrefixes: [''] }), /exemptCommandPrefixes\[0\] trim 后不能为空/);
  assert.throws(() => apply(ctx, { exemptCommandPrefixes: ['  '] }), /exemptCommandPrefixes\[0\] trim 后不能为空/);
  assert.throws(() => apply(ctx, { exemptCommandPrefixes: ['git\n'] }), /exemptCommandPrefixes\[0\] 不能包含换行/);
  assert.throws(() => apply(ctx, { exemptCommandPrefixes: ['git\r\nstatus'] }), /exemptCommandPrefixes\[0\] 不能包含换行/);
});

// ---------------------------------------------------------------------------
// 计数与提醒：豁免只影响「是否计入」
// ---------------------------------------------------------------------------

test('豁免工具与豁免命令不计数、不提醒、不消耗 hardLimit', async () => {
  const gate = mount({
    freeLimit: 1,
    hardLimit: 2,
    confirmWord: 'dada',
    exemptTools: ['write'],
    exemptCommandPrefixes: ['git'],
  });

  // 大量豁免调用：始终放行、无提醒
  for (let i = 0; i < 10; i++) {
    assert.equal((await gate.pre('write'))?.kind, 'accept');
    assert.equal(await gate.post('write'), undefined);
    assert.equal((await gate.pre('pwsh', 'git status'))?.kind, 'accept');
    assert.equal(await gate.post('pwsh', 'git status'), undefined);
  }

  // 豁免调用没有推高计数：第一次非豁免操作仍是第 1 次
  assert.equal((await gate.pre('edit'))?.kind, 'accept');
  const notice = await gate.post('edit');
  assert.match(notice, /本轮第 1\/1 次持久化：edit/);

  // 第一次非豁免后夹入豁免调用：不重置计数，也不触发 ask
  for (let i = 0; i < 10; i++) {
    assert.equal((await gate.pre('write'))?.kind, 'accept');
    assert.equal((await gate.pre('pwsh', 'git log -1'))?.kind, 'accept');
  }
  assert.equal(await gate.post('write'), undefined, '豁免调用不注入提醒');
  assert.equal(await gate.post('pwsh', 'git log -1'), undefined, '豁免调用不注入提醒');

  // 第二次非豁免操作达到 hardLimit，仍然被拦
  const second = await gate.pre('edit');
  assert.equal(second?.kind, 'ask');
  assert.match(String(second?.reason), /dada/);
});

test('非豁免命令仍受 hardLimit 约束（gitk 不会被 git 前缀误放行）', async () => {
  const gate = mount({
    freeLimit: 1,
    hardLimit: 2,
    exemptTools: ['write'],
    exemptCommandPrefixes: ['git'],
  });
  for (let i = 0; i < 10; i++) await gate.pre('write');
  assert.equal((await gate.pre('pwsh', 'gitk --all'))?.kind, 'accept');
  assert.match(await gate.post('pwsh', 'gitk --all'), /本轮第 1\/1 次持久化：pwsh/);
  assert.equal((await gate.pre('pwsh', 'gitk --all'))?.kind, 'ask');
});

test('链式/重定向命令不因前缀豁免，仍计数并触发 hardLimit', async () => {
  for (const command of [
    'git status && Remove-Item x',
    'git status; Remove-Item x',
    'git status > out.txt',
    'git status | Remove-Item x',
    'git status\nRemove-Item x',
    'git status `whoami`',
    'git status $(Remove-Item x)',
  ]) {
    const gate = mount({ freeLimit: 1, hardLimit: 2, exemptCommandPrefixes: ['git'] });
    assert.equal((await gate.pre('pwsh', command))?.kind, 'accept', command);
    assert.match(await gate.post('pwsh', command), /本轮第 1\/1 次持久化：pwsh/, command);
    assert.equal((await gate.pre('pwsh', command))?.kind, 'ask', command);
  }
});

test('不含分隔/执行/重定向/子表达式片段的普通前缀命令仍被豁免', async () => {
  const gate = mount({ freeLimit: 1, hardLimit: 2, exemptCommandPrefixes: ['git status'] });
  for (let i = 0; i < 10; i++) {
    assert.equal((await gate.pre('pwsh', 'git status -s'))?.kind, 'accept');
    assert.equal(await gate.post('pwsh', 'git status -s'), undefined);
  }
  assert.equal((await gate.pre('pwsh', 'gitk --all'))?.kind, 'accept');
  assert.match(await gate.post('pwsh', 'gitk --all'), /本轮第 1\/1 次持久化：pwsh/);
  assert.equal((await gate.pre('pwsh', 'gitk --all'))?.kind, 'ask');
});

test('默认空配置下 git status 仍按原有逻辑计数并触发 hardLimit', async () => {
  const gate = mount({ freeLimit: 1, hardLimit: 2 });
  assert.equal((await gate.pre('pwsh', 'git status'))?.kind, 'accept');
  assert.match(await gate.post('pwsh', 'git status'), /本轮第 1\/1 次持久化：pwsh/);
  assert.equal((await gate.pre('pwsh', 'git status'))?.kind, 'ask');
});

test('豁免不绕过微信通道的中途交互拦截', async () => {
  const { ctx, handlers } = makeCtx({ wechatQueue: { owns: () => true } });
  apply(ctx, {
    freeLimit: 1,
    hardLimit: 2,
    exemptTools: ['ask-user-question'],
  });
  const agent = { id: 'a', session: { id: 'wechat-session' } };
  const decision = await handlers['tools/pre-execute'](
    { name: 'ask-user-question', agent, arguments: {} },
    async () => ({ kind: 'accept' }),
  );
  assert.equal(decision?.kind, 'deny');
  assert.match(String(decision?.reason), /微信通道/);
});
