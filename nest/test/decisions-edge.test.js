// 批红卡的边界(2026-12 补测):payload 校验的边界值、id / 回调串的形状、跨年与闰日的「明天 18:15」、
// 记录文件损坏,以及几条状态流转里现有测试没走到的分支(已改天的卡再点、res 的各种结论落到什么状态)。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ID_RE, newId, cbData, parseCb, hasOption, validatePayload, nextDayAt, loadDecision, saveDecision, listDecisions,
} from '../lib/decisions.js';
import { handleCallback, settleDecisions, isPermanentTelegramError } from '../lib/decision-flow.js';

const PAYLOAD = {
  date: '2026-11-03', slot: '18:30', dryRun: false,
  entries: [{ key: '视频号|2026-11-03|18:30|87', platform: '视频号', name: '片子', fp: '0123456789abcdef' }],
};
const entry = (i, extra = {}) => ({ key: `快手|2026-11-03|18:30|${i}`, platform: '快手', name: `n${i}`, fp: 'fedcba9876543210', ...extra });

test('validatePayload:entries 1 条与 6 条合格,0 条与 7 条拒收', () => {
  assert.equal(validatePayload('autopub-release', PAYLOAD), null);
  assert.equal(validatePayload('autopub-release', { ...PAYLOAD, entries: [1, 2, 3, 4, 5, 6].map((i) => entry(i)) }), null);
  assert.match(validatePayload('autopub-release', { ...PAYLOAD, entries: [] }), /1–6/);
  assert.match(validatePayload('autopub-release', { ...PAYLOAD, entries: [1, 2, 3, 4, 5, 6, 7].map((i) => entry(i)) }), /1–6/);
});

test('validatePayload:dryRun 只收布尔;name 80 字合格、81 字拒收;fp 大写十六进制拒收;日期与 key 对不上拒收', () => {
  assert.match(validatePayload('autopub-release', { ...PAYLOAD, dryRun: 'false' }), /布尔/);
  assert.equal(validatePayload('autopub-release', { ...PAYLOAD, dryRun: undefined }), null);
  assert.equal(validatePayload('autopub-release', { ...PAYLOAD, entries: [entry(1, { name: '名'.repeat(80) })] }), null);
  assert.match(validatePayload('autopub-release', { ...PAYLOAD, entries: [entry(1, { name: '名'.repeat(81) })] }), /name/);
  assert.match(validatePayload('autopub-release', { ...PAYLOAD, entries: [entry(1, { fp: '0123456789ABCDEF' })] }), /fp/);
  assert.match(validatePayload('autopub-release', { ...PAYLOAD, date: '2026-11-04' }), /对不上/);
  assert.match(validatePayload('autopub-release', { ...PAYLOAD, entries: [entry(1, { platform: '视频号' })] }), /对不上/);
  assert.match(validatePayload('autopub-release', null), /缺失/);
  assert.match(validatePayload('nope', PAYLOAD), /未知 kind/);
  assert.equal(validatePayload('ping', undefined), null);
});

test('newId 的结果总能通过 ID_RE;回调串往返,id 用满 16 位也不超 64 字节', () => {
  // 1972 年之后的毫秒数转 36 进制都是 8 位起,加 4 位随机正好落在 6–16 位里
  for (const ms of [Date.parse('2001-01-01T00:00:00Z'), Date.parse('2026-12-03T00:00:00Z'), Date.parse('2099-12-31T23:59:59Z')]) {
    const id = newId(ms);
    assert.match(id, ID_RE, id);
    assert.deepEqual(parseCb(cbData(id, 'later')), { id, key: 'later' });
  }
  const longId = 'z'.repeat(16);
  assert.ok(Buffer.byteLength(cbData(longId, 'abcdefgh')) <= 64);
  for (const bad of ['', null, undefined, 'd:ABCDEF:go', 'd:abc:go', 'd:abcdef:', 'x:abcdef:go', 'd:abcdef:go:extra', 'd:../../x:go']) {
    assert.equal(parseCb(bad), null, String(bad));
  }
  assert.equal(hasOption('ping', 'later'), false);
  assert.equal(hasOption('nope', 'go'), false);
});

test('nextDayAt:东八区跨年、跨月、闰日都落在「次日 18:15 北京时间」', () => {
  // 北京时间 2026-12-31 23:59 → 2027-01-01 18:15
  assert.equal(nextDayAt(Date.parse('2026-12-31T15:59:00Z')), '2027-01-01T10:15:00.000Z');
  // 北京时间 2027-01-01 00:00(UTC 还在 12-31)→ 2027-01-02 18:15
  assert.equal(nextDayAt(Date.parse('2026-12-31T16:00:00Z')), '2027-01-02T10:15:00.000Z');
  // 闰年 2 月 28 日 → 2 月 29 日;平年 → 3 月 1 日
  assert.equal(nextDayAt(Date.parse('2028-02-28T04:00:00Z')), '2028-02-29T10:15:00.000Z');
  assert.equal(nextDayAt(Date.parse('2026-02-28T04:00:00Z')), '2026-03-01T10:15:00.000Z');
  // 北京时间当天 18:15 之后点「改天」,也是明天而不是今天
  assert.equal(nextDayAt(Date.parse('2026-11-03T11:00:00Z')), '2026-11-04T10:15:00.000Z');
});

test('loadDecision 拒绝不合规 id(含路径穿越);listDecisions 跳过损坏文件与没有 id 的记录', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'dec-edge-'));
  assert.equal(await loadDecision(dataDir, '../../etc/passwd'), null);
  assert.equal(await loadDecision(dataDir, 'ABCDEF'), null);
  assert.deepEqual(await listDecisions(dataDir), []); // 目录还不存在
  await saveDecision(dataDir, { id: 'aaaaaa', kind: 'ping', status: 'pending' });
  await writeFile(join(dataDir, 'decisions', 'bbbbbb.json'), '{half');
  await writeFile(join(dataDir, 'decisions', 'cccccc.json'), JSON.stringify({ kind: 'ping' }));
  await writeFile(join(dataDir, 'decisions', 'notes.txt'), 'x');
  assert.deepEqual((await listDecisions(dataDir)).map((d) => d.id), ['aaaaaa']);
});

test('isPermanentTelegramError:4xx(除 429)算永久,429 / 5xx / 网络错不算', () => {
  assert.equal(isPermanentTelegramError({ status: 400 }), true);
  assert.equal(isPermanentTelegramError({ telegramCode: 403, status: 200 }), true);
  assert.equal(isPermanentTelegramError({ status: 429 }), false);
  assert.equal(isPermanentTelegramError({ status: 502 }), false);
  assert.equal(isPermanentTelegramError(new Error('ECONNRESET')), false);
  assert.equal(isPermanentTelegramError(undefined), false);
});

// ── 状态流转 ──
const CHAT = '4242';
async function harness() {
  const root = await mkdtemp(join(tmpdir(), 'dec-flow-edge-'));
  const dataDir = join(root, 'data');
  const opsDir = join(root, 'ops');
  await mkdir(dataDir); await mkdir(opsDir);
  let t = Date.parse('2026-11-02T13:00:00Z');
  const calls = { answer: [], edit: [], send: [], kick: 0, log: [] };
  const deps = {
    answer: async (_id, text) => { calls.answer.push(text); },
    edit: async (a) => { calls.edit.push(a); },
    send: async (a) => { calls.send.push(a); return { message_id: 900 + calls.send.length }; },
    kick: async () => { calls.kick += 1; return 0; },
    now: () => t,
    log: (m) => { calls.log.push(m); },
  };
  return { root, dataDir, opsDir, calls, ctx: { chatId: CHAT, dataDir, opsDir, deps }, advance: (ms) => { t += ms; } };
}
const click = (id, key) => ({
  callback_query: { id: 'cq', data: cbData(id, key), from: { id: Number(CHAT) }, message: { message_id: 77, chat: { id: Number(CHAT) } } },
});
const pending = (id) => ({ id, kind: 'autopub-release', text: '卡', payload: PAYLOAD, status: 'pending', messageId: 77 });

test('已点「改天」的卡再点「发」:只答「已经定过了:改天」,不写 req、不踢、状态不变', async () => {
  const h = await harness();
  await saveDecision(h.dataDir, pending('snz001'));
  assert.equal(await handleCallback(click('snz001', 'later'), h.ctx), 'snoozed');
  assert.equal(await handleCallback(click('snz001', 'go'), h.ctx), 'already');
  assert.match(h.calls.answer.at(-1), /已经定过了:改天/);
  assert.equal(h.calls.kick, 0);
  assert.equal((await loadDecision(h.dataDir, 'snz001')).status, 'snoozed');
  await assert.rejects(readdir(join(h.opsDir, 'release-queue')), { code: 'ENOENT' });
});

test('res 的结论决定终态:ok / dry / declined → done,partial / stale / unknown / 认不出的 → failed;lines 不是数组按空', async () => {
  const cases = [['ok', 'done'], ['dry', 'done'], ['declined', 'done'], ['partial', 'failed'], ['stale', 'failed'], ['unknown', 'failed'], ['weird', 'failed']];
  for (const [outcome, status] of cases) {
    const h = await harness();
    const id = `res${outcome.slice(0, 3)}x`.padEnd(6, 'x');
    await saveDecision(h.dataDir, { ...pending(id), status: 'queued', choice: 'go', decidedAt: Date.parse('2026-11-02T13:00:00Z') });
    await mkdir(join(h.opsDir, 'release-queue'), { recursive: true });
    await writeFile(join(h.opsDir, 'release-queue', `${id}.res.json`), JSON.stringify({ outcome, lines: 'not-an-array' }));
    await settleDecisions(h.ctx);
    const d = await loadDecision(h.dataDir, id);
    assert.equal(d.status, status, outcome);
    assert.deepEqual(d.result.lines, []);
    assert.equal(d.notified, true, `${outcome}:结论应已改到卡上`);
    assert.equal(h.calls.edit.length, 1);
  }
});

test('res 文件损坏或没有 outcome:当没结果,不改卡、不判失败', async () => {
  for (const body of ['{half', JSON.stringify({ lines: ['x'] })]) {
    const h = await harness();
    await saveDecision(h.dataDir, { ...pending('brkres'), status: 'queued', choice: 'go', decidedAt: Date.parse('2026-11-02T13:00:00Z'), lastKickAt: Date.parse('2026-11-02T13:00:00Z') });
    await mkdir(join(h.opsDir, 'release-queue'), { recursive: true });
    await writeFile(join(h.opsDir, 'release-queue', 'brkres.res.json'), body);
    await settleDecisions(h.ctx);
    const d = await loadDecision(h.dataDir, 'brkres');
    assert.equal(d.status, 'queued');
    assert.equal(d.result, undefined);
    assert.equal(h.calls.edit.length, 0);
  }
});

test('一条决策记录在 settle 里出错,不连累后面的记录', async () => {
  const h = await harness();
  // 第一条:queued 但 opsDir 下 release-queue 是个文件,写 req 会抛
  await writeFile(join(h.opsDir, 'release-queue'), 'not a dir');
  await saveDecision(h.dataDir, { ...pending('aaaaaa'), status: 'queued', choice: 'go', decidedAt: 0 });
  // 第二条:snoozed 且到点
  await saveDecision(h.dataDir, { ...pending('bbbbbb'), status: 'snoozed', choice: 'later', reaskAt: '2026-11-01T00:00:00.000Z' });
  await settleDecisions(h.ctx);
  assert.equal((await loadDecision(h.dataDir, 'bbbbbb')).status, 'reasked');
  assert.equal(h.calls.send.length, 1, '后继卡照发');
  assert.ok(h.calls.log.some((m) => m.includes('settle aaaaaa 出错')), h.calls.log.join('\n'));
});
