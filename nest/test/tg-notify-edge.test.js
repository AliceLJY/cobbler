// 发送与报警的边界(2026-12 补测):超长内容切分的边界值、多段发送中途失败、发送重试的退避、
// 报警脚本超时 / 参数原样传递。网络全部用 fetchImpl 桩掉,报警用临时 bash 桩,不连真实 Telegram。
// 末尾一条「切分不切断 emoji」标成 todo:按现在的写法会失败(见 PR 说明「疑似 bug」)。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { splitForTelegram, sendTelegramMessage, editMessage } from '../lib/tg-send.js';
import { notifyFailure, firstLine } from '../lib/notify-fail.js';

const okRes = (id = 1) => ({ ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: id } }) });
const errRes = (status, description = 'x') => ({ ok: false, status, json: async () => ({ ok: false, error_code: status, description }) });

test('splitForTelegram:恰好 4096 一条;4097 拆两条;拆完拼回去一字不差', () => {
  assert.deepEqual(splitForTelegram('a'.repeat(4096)).map((p) => p.length), [4096]);
  assert.deepEqual(splitForTelegram('a'.repeat(4097)).map((p) => p.length), [4096, 1]);
  const lines = Array.from({ length: 900 }, (_, i) => `第 ${i} 行:mixed 中英 text`);
  const text = lines.join('\n');
  const parts = splitForTelegram(text);
  assert.ok(parts.length > 1);
  for (const p of parts) assert.ok(p.length <= 4096, `段长 ${p.length}`);
  assert.equal(parts.join('\n'), text, '按行拆的段之间补回换行就是原文');
});

test('splitForTelegram:一行恰好等于上限时自成一段,前后的短行不并进来超限', () => {
  const text = ['短', 'x'.repeat(10), '尾'].join('\n');
  const parts = splitForTelegram(text, 10);
  assert.deepEqual(parts, ['短', 'x'.repeat(10), '尾']);
  for (const p of parts) assert.ok(p.length <= 10);
  // 两行拼起来连同中间的换行恰好 = 上限时合成一段;多 1 个字(换行算进去)就得拆
  assert.deepEqual(splitForTelegram('aaa\nbbbbbb', 10), ['aaa\nbbbbbb']);
  assert.deepEqual(splitForTelegram('aaaa\nbbbbbb', 10), ['aaaa', 'bbbbbb']);
});

test('splitForTelegram:超长单行夹在中间时,前面攒的先发、硬切的段不超限、后面接着攒', () => {
  const text = ['aa', 'b'.repeat(25), 'cc', 'dd'].join('\n');
  const parts = splitForTelegram(text, 10);
  assert.deepEqual(parts, ['aa', 'bbbbbbbbbb', 'bbbbbbbbbb', 'bbbbb', 'cc\ndd']);
});

test('sendTelegramMessage:多段发送时第二段失败 → 抛错,第一段只发了一次,第三段不发', async () => {
  const sent = [];
  let n = 0;
  const fetchImpl = async (_url, init) => {
    n += 1;
    const body = JSON.parse(init.body);
    sent.push(body.text.slice(0, 5));
    return body.text.startsWith('BBBBB') ? errRes(502, 'bad gateway') : okRes(n);
  };
  const text = ['A'.repeat(4000), 'B'.repeat(4000), 'C'.repeat(4000)].join('\n');
  await assert.rejects(
    sendTelegramMessage({ token: 't', chatId: 1, text }, { fetchImpl, retries: 2, baseDelayMs: 1 }),
    /not ok \(502\) bad gateway/,
  );
  assert.deepEqual(sent, ['AAAAA', 'BBBBB', 'BBBBB']);
});

test('sendTelegramMessage:网络层抛错也重试,退避按 baseDelay×2^i 递增', async () => {
  const stamps = [];
  let calls = 0;
  const fetchImpl = async () => {
    stamps.push(Date.now());
    if (++calls < 3) throw Object.assign(new Error('fetch failed'), { code: 'ECONNRESET' });
    return okRes(5);
  };
  const r = await sendTelegramMessage({ token: 't', chatId: 1, text: 'x' }, { fetchImpl, baseDelayMs: 40 });
  assert.equal(r.message_id, 5);
  assert.equal(calls, 3);
  assert.ok(stamps[1] - stamps[0] >= 35, `第一次退避 ${stamps[1] - stamps[0]}ms`);
  assert.ok(stamps[2] - stamps[1] >= 75, `第二次退避 ${stamps[2] - stamps[1]}ms`);
});

test('sendTelegramMessage:返回体不是 JSON 也不崩,按失败处理并带上状态码', async () => {
  const fetchImpl = async () => ({ ok: false, status: 504, json: async () => { throw new SyntaxError('Unexpected token <'); } });
  await assert.rejects(
    sendTelegramMessage({ token: 't', chatId: 1, text: 'x' }, { fetchImpl, retries: 1 }),
    (e) => e.status === 504 && /not ok \(504\)/.test(e.message),
  );
});

test('sendTelegramMessage:缺 chatId 不发任何请求就抛', async () => {
  let calls = 0;
  await assert.rejects(sendTelegramMessage({ token: 't', chatId: undefined, text: 'x' }, { fetchImpl: async () => { calls++; return okRes(); } }), /missing token\/chatId/);
  assert.equal(calls, 0);
});

test('editMessage:恰好 4000 字不截;4001 字截成 3999 + 省略号', async () => {
  const bodies = [];
  const fetchImpl = async (_u, init) => { bodies.push(JSON.parse(init.body)); return okRes(); };
  await editMessage({ token: 't', chatId: 1, messageId: 2, text: 'x'.repeat(4000) }, { fetchImpl });
  await editMessage({ token: 't', chatId: 1, messageId: 2, text: 'x'.repeat(4001) }, { fetchImpl });
  assert.equal(bodies[0].text.length, 4000);
  assert.equal(bodies[1].text.length, 4000);
  assert.ok(bodies[1].text.endsWith('…'));
});

// ── notify-fail ──
async function stub(dir, script) {
  const p = join(dir, 'notify-stub.sh');
  await writeFile(p, `#!/bin/bash\n${script}\n`, { mode: 0o755 });
  return p;
}

test('notifyFailure:报警脚本超时 → 不抛、返回 false,日志写明「超时被杀」', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'notify-edge-'));
  const bin = await stub(dir, 'sleep 5');
  const logs = [];
  const t0 = Date.now();
  assert.equal(await notifyFailure('x', { bin, timeout: 300, log: (m) => logs.push(m) }), false);
  assert.ok(Date.now() - t0 < 4000, '没有等满 5 秒');
  assert.equal(logs.length, 1);
  assert.match(logs[0], /超时被杀 SIGTERM/);
});

test('notifyFailure:多行、引号、$、反引号的文本作为一个参数原样到脚本,不被 shell 展开', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'notify-edge-'));
  const out = join(dir, 'got.txt');
  const bin = await stub(dir, `printf '%s' "$1" > "${out}"; echo "$#" > "${out}.argc"`);
  const text = '第一行 "双引号" \'单引号\'\n$HOME `whoami` $(id) ; rm -rf /tmp/nope\n🎉 中英 mixed';
  assert.equal(await notifyFailure(text, { bin, log: () => {} }), true);
  assert.equal(await readFile(out, 'utf8'), text);
  assert.equal((await readFile(`${out}.argc`, 'utf8')).trim(), '1');
});

test('firstLine:各种奇怪的错误对象都给出一行字符串', () => {
  assert.equal(firstLine(undefined), 'undefined');
  assert.equal(firstLine({ message: 'm1\nm2' }), 'm1');
  assert.equal(firstLine({ code: 'X' }), '[object Object]');
  assert.equal(firstLine(new Error('')), '');
  assert.equal(firstLine('\n第二行才有字'), '');
  assert.equal(firstLine('a'.repeat(10), 3), 'aaa');
});

test('splitForTelegram:硬切时不把 emoji 的两半切到两条消息里', { todo: '疑似 bug:按 UTF-16 下标硬切,会留下半个代理对' }, () => {
  const text = `${'a'.repeat(4095)}😀b`;
  const parts = splitForTelegram(text);
  for (const p of parts) {
    assert.ok(!/[\ud800-\udbff]$/.test(p), '段尾不能是孤立的高位代理');
    assert.ok(!/^[\udc00-\udfff]/.test(p), '段首不能是孤立的低位代理');
  }
  assert.equal(parts.join(''), text);
});

test('sendTelegramMessage:永久性 4xx(400 chat not found)只调一次、立即抛;429 / 5xx 照旧重试', async () => {
  let calls = 0;
  const t0 = Date.now();
  await assert.rejects(
    sendTelegramMessage({ token: 't', chatId: 1, text: 'x' }, { fetchImpl: async () => { calls++; return errRes(400, 'Bad Request: chat not found'); }, baseDelayMs: 200 }),
    (e) => e.telegramCode === 400,
  );
  assert.equal(calls, 1);
  assert.ok(Date.now() - t0 < 150, '没有退避等待');
  for (const status of [429, 503]) {
    calls = 0;
    await assert.rejects(sendTelegramMessage({ token: 't', chatId: 1, text: 'x' }, { fetchImpl: async () => { calls++; return errRes(status); }, baseDelayMs: 1 }));
    assert.equal(calls, 3, String(status));
  }
});
