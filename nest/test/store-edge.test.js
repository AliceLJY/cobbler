// 状态文件的边界(2026-12 补测):文件不存在、内容损坏、内容是合法 JSON 但形状不对、两个任务同时写。
// 「同一文件同时写」「并发心跳」「大小不同的并发写」三组是并发回归测试(临时文件名唯一 + 进程内按文件排队)。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  readJSON, writeJSONAtomic, readState, writeState, writeCard, readCardByDate, listCards, appendHeartbeat,
} from '../lib/store.js';

const fresh = () => mkdtemp(join(tmpdir(), 'store-edge-'));

test('readState / readCardByDate:目录或文件不存在 → null,不抛', async () => {
  const d = await fresh();
  assert.equal(await readState(d), null);
  assert.equal(await readState(join(d, 'no', 'such', 'dir')), null);
  assert.equal(await readCardByDate(d, '2026-07-02'), null);
});

test('readJSON:空文件、写了一半的 JSON、二进制垃圾 → 都回落到 fallback', async () => {
  const d = await fresh();
  for (const [name, body] of [['empty', ''], ['half', '{"mood": "happy", "diary": ['], ['junk', '\u0000ÿ\u0001']]) {
    await writeFile(join(d, `${name}.json`), body);
    assert.deepEqual(await readJSON(join(d, `${name}.json`), { fb: name }), { fb: name });
  }
});

test('writeJSONAtomic:目标目录不存在时自动建;写完不留 .tmp;可读回', async () => {
  const d = await fresh();
  const file = join(d, 'a', 'b', 'c.json');
  await writeJSONAtomic(file, { 中文: '值', n: 1 });
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { 中文: '值', n: 1 });
  assert.deepEqual(await readdir(join(d, 'a', 'b')), ['c.json']);
});

test('writeState 覆盖损坏的 state.json 之后能正常读回', async () => {
  const d = await fresh();
  await writeFile(join(d, 'state.json'), '{broken');
  assert.equal(await readState(d), null);
  await writeState(d, { mood: 'calm', diary: [] });
  assert.deepEqual(await readState(d), { mood: 'calm', diary: [] });
});

test('listCards:没有 cards 目录 → 空;损坏的卡与非 .json 文件跳过;按日期新到旧、limit 生效', async () => {
  const d = await fresh();
  assert.deepEqual(await listCards(d), []);
  for (const date of ['2026-06-30', '2026-07-01', '2026-07-02']) await writeCard(d, { date, title: date });
  await writeFile(join(d, 'cards', '2026-07-03.json'), 'not json');
  await writeFile(join(d, 'cards', 'README.txt'), 'x');
  await writeFile(join(d, 'cards', '2026-07-04.json.tmp'), '{}');
  const all = await listCards(d);
  assert.deepEqual(all.map((c) => c.date), ['2026-07-02', '2026-07-01', '2026-06-30']);
  const clean = await fresh();
  for (const date of ['2026-06-30', '2026-07-01', '2026-07-02']) await writeCard(clean, { date, title: date });
  assert.deepEqual((await listCards(clean, 2)).map((c) => c.date), ['2026-07-02', '2026-07-01']);
});

test('appendHeartbeat:文件不存在从空开始;损坏从空开始;只留最近 100 条', async () => {
  const d = await fresh();
  await appendHeartbeat(d, 'h0');
  assert.deepEqual(await readJSON(join(d, 'heartbeats.json'), null), ['h0']);
  await writeFile(join(d, 'heartbeats.json'), '[1,2,');
  await appendHeartbeat(d, 'after-corrupt');
  assert.deepEqual(await readJSON(join(d, 'heartbeats.json'), null), ['after-corrupt']);
  for (let i = 0; i < 120; i++) await appendHeartbeat(d, `h${i}`);
  const arr = await readJSON(join(d, 'heartbeats.json'), null);
  assert.equal(arr.length, 100);
  assert.equal(arr.at(-1), 'h119');
  assert.equal(arr[0], 'h20');
});

test('两个任务同时写不同文件(state 与当天卡片):互不干扰,两份都完整', async () => {
  const d = await fresh();
  await mkdir(join(d, 'cards'), { recursive: true });
  await Promise.all([
    writeState(d, { mood: 'happy', diary: [] }),
    writeCard(d, { date: '2026-07-02', title: 'T' }),
    appendHeartbeat(d, 'h'),
  ]);
  assert.equal((await readState(d)).mood, 'happy');
  assert.equal((await readCardByDate(d, '2026-07-02')).title, 'T');
  assert.deepEqual(await readJSON(join(d, 'heartbeats.json'), null), ['h']);
});

test('同一文件先后写:后写的赢,读到的总是一份完整 JSON', async () => {
  const d = await fresh();
  const file = join(d, 'x.json');
  for (let i = 0; i < 20; i++) await writeJSONAtomic(file, { i, pad: 'p'.repeat(i * 100) });
  assert.equal((await readJSON(file, null)).i, 19);
});

test('同一文件被两个任务同时写:两次都应成功,结果是其中一份完整内容', async () => {
  const d = await fresh();
  const file = join(d, 'x.json');
  const r = await Promise.allSettled([writeJSONAtomic(file, { a: 1 }), writeJSONAtomic(file, { b: 2 })]);
  assert.deepEqual(r.map((x) => x.status), ['fulfilled', 'fulfilled']);
  const final = await readJSON(file, null);
  assert.ok(JSON.stringify(final) === '{"a":1}' || JSON.stringify(final) === '{"b":2}', JSON.stringify(final));
});

test('两次心跳同时到:两条都应记下', async () => {
  const d = await fresh();
  const r = await Promise.allSettled([appendHeartbeat(d, 'h1'), appendHeartbeat(d, 'h2')]);
  assert.deepEqual(r.map((x) => x.status), ['fulfilled', 'fulfilled']);
  assert.deepEqual((await readJSON(join(d, 'heartbeats.json'), [])).sort(), ['h1', 'h2']);
});

test('两个大小不同的并发写之后,文件是合法 JSON,且不留 .tmp', async () => {
  for (const size of [2000, 200000]) {
    const d = await fresh();
    const file = join(d, 'x.json');
    const r = await Promise.allSettled([
      writeJSONAtomic(file, { a: 'x'.repeat(size) }),
      writeJSONAtomic(file, { b: 'y'.repeat(Math.floor(size / 3)) }),
    ]);
    assert.deepEqual(r.map((x) => x.status), ['fulfilled', 'fulfilled']);
    const final = JSON.parse(await readFile(file, 'utf8'));
    assert.ok(final.a || final.b);
    assert.deepEqual(await readdir(d), ['x.json']);
  }
});

test('并发心跳 20 条:一条不丢', async () => {
  const d = await fresh();
  const r = await Promise.allSettled(Array.from({ length: 20 }, (_, i) => appendHeartbeat(d, `h${i}`)));
  assert.ok(r.every((x) => x.status === 'fulfilled'));
  assert.equal((await readJSON(join(d, 'heartbeats.json'), [])).length, 20);
});
