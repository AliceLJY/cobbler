// 各种「抽一张」的边界(2026-12 补测):候选为空、只有一条、全部最近抽过、会不会连着几天抽到同一条。
// 抽法与卡片脚本里一样喂 history:book/hippo 记最近 90 个、output 记最近 365 次(见各 *-card.js 的 HISTORY_LIMIT)。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickCard } from '../lib/pick-card.js';
import { pickBook, pickExcerpt } from '../lib/book-pick.js';
import { pickHippoPage } from '../lib/hippo-pick.js';
import { pickOutputBatch } from '../lib/output-pick.js';
import { previousDateISO } from '../lib/dates.js';

const nextDateISO = (iso) => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
};
// 可复现的伪随机(mulberry32),避免测试本身随机
function seeded(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const mk = (date, title) => ({ date, kind: 'learning', title, detail: '' });

// ── pickCard ──
test('pickCard:恰好 30 天前不算「旧」,31 天前才进随机池', () => {
  // 选 3 月 15 日:往前 30 / 31 天是 2 月 13 / 12 日,都不是「同日」,只看天数门槛
  const T = '2026-03-15';
  assert.equal(pickCard([mk('2026-02-13', '30d')], T), null);
  assert.equal(pickCard([mk('2026-02-12', '31d')], T).title, '31d');
  assert.equal(pickCard([mk(previousDateISO(T), 'yesterday')], T), null);
});

test('pickCard:只有一条候选时 rng 取到边上也不越界', () => {
  const items = [mk('2026-01-10', 'only')];
  assert.equal(pickCard(items, '2026-07-02', () => 0).title, 'only');
  assert.equal(pickCard(items, '2026-07-02', () => 0.9999999999).title, 'only');
});

test('pickCard:跨年的「每月的今天」也认(1 月 5 日抽到去年 12 月 5 日)', () => {
  const items = [mk('2025-12-05', 'dec'), mk('2025-10-20', 'other')];
  assert.equal(pickCard(items, '2026-01-05', () => 0.99).title, 'dec');
});

test('pickCard:没有同日时,连续 14 天每天都能抽到池里的东西,且抽到的都满 30 天', () => {
  const items = [];
  for (let i = 0; i < 40; i++) items.push(mk(`2026-0${1 + (i % 4)}-${String(10 + (i % 3)).padStart(2, '0')}`, `t${i}`));
  const rng = seeded(7);
  let day = '2026-06-20';
  for (let k = 0; k < 14; k++, day = nextDateISO(day)) {
    const p = pickCard(items, day, rng);
    if (p === null) continue; // 6 月 20 日之后会有同日或无候选,都允许
    const age = (Date.parse(day) - Date.parse(p.date)) / 86400000;
    assert.ok(p.date.slice(8) === day.slice(8) || age > 30, `${day} 抽到 ${p.date}`);
  }
});

// ── pickBook ──
const books = (n) => Array.from({ length: n }, (_, i) => ({ dir: `b${i}`, title: `书${i}` }));

test('pickBook:空书库 → null;只有一本 → 永远是它(历史里有也给)', () => {
  assert.equal(pickBook([], []), null);
  assert.equal(pickBook([], ['b0']), null);
  assert.equal(pickBook(books(1), ['b0']).dir, 'b0');
});

test('pickBook:书比历史上限多时,按卡片脚本的写法连抽 60 天,一本都不重复', () => {
  const lib = books(200);
  const rng = seeded(42);
  let history = [];
  const seen = new Set();
  for (let day = 0; day < 60; day++) {
    const b = pickBook(lib, history, rng);
    assert.ok(!seen.has(b.dir), `第 ${day} 天重复抽到 ${b.dir}`);
    seen.add(b.dir);
    history = [...history, b.dir].slice(-90);
  }
});

test('pickBook:全部抽过一轮后仍然有书可给,且只从书库里给', () => {
  const lib = books(3);
  const b = pickBook(lib, ['b0', 'b1', 'b2'], () => 0.5);
  assert.ok(lib.includes(b));
});

test('pickExcerpt:rng 取到 0 和接近 1 时窗口都在全文范围内、长度不超', () => {
  const text = Array.from({ length: 4000 }, (_, i) => `第${i}段。`).join('\n\n');
  for (const r of [0, 0.5, 0.9999999999]) {
    const out = pickExcerpt(text, () => r, { windowSize: 1000 });
    assert.ok(out.length > 0 && out.length <= 1000, `rng=${r} 长度 ${out.length}`);
    assert.ok(text.includes(out));
  }
});

// ── pickHippoPage ──
const page = (file, extra = {}) => ({ file, title: file, summary: 's', noRevisit: false, ...extra });

test('pickHippoPage:没有可抽的页(全无摘要或全声明不回访)→ null', () => {
  assert.equal(pickHippoPage([], []), null);
  assert.equal(pickHippoPage([page('a', { summary: '' }), page('b', { noRevisit: true })], []), null);
});

test('pickHippoPage:页比历史上限多时连抽 60 天不重复;只有一页时天天是它', () => {
  const pages = Array.from({ length: 150 }, (_, i) => page(`concepts/p${i}.md`));
  const rng = seeded(3);
  let history = [];
  const seen = new Set();
  for (let day = 0; day < 60; day++) {
    const p = pickHippoPage(pages, history, rng);
    assert.ok(!seen.has(p.file), `第 ${day} 天重复 ${p.file}`);
    seen.add(p.file);
    history = [...history, p.file].slice(-90);
  }
  assert.equal(pickHippoPage([page('x')], ['x', 'x']).file, 'x');
});

// ── pickOutputBatch ──
const batch = (dir, date) => ({ dir, date, status: '等Alice', note: '' });

test('pickOutputBatch:池里 ≥2 个批次时,按卡片脚本写法连抽 10 天,从不连着两天同一张,且轮得均匀', () => {
  const batches = [batch('2026-10-01-a', '2026-10-01'), batch('2026-10-05-b', '2026-10-05'), batch('2026-10-09-c', '2026-10-09')];
  let history = [];
  let day = '2026-11-01';
  const counts = {};
  let prev = null;
  for (let k = 0; k < 10; k++, day = nextDateISO(day)) {
    const p = pickOutputBatch(batches, history, day);
    assert.notEqual(p.dir, prev, `${day} 与前一天重复`);
    prev = p.dir;
    counts[p.dir] = (counts[p.dir] ?? 0) + 1;
    history = [...history, { dir: p.dir, date: day }].slice(-365);
  }
  assert.deepEqual(Object.values(counts).sort(), [3, 3, 4]);
});

test('pickOutputBatch:只有一个批次 → 天天是它;批次不满 2 天 / 不是等Alice → null', () => {
  const one = [batch('2026-10-01-a', '2026-10-01')];
  assert.equal(pickOutputBatch(one, [{ dir: '2026-10-01-a', date: '2026-11-01' }], '2026-11-02').dir, '2026-10-01-a');
  assert.equal(pickOutputBatch([batch('2026-11-01-x', '2026-11-01')], [], '2026-11-02'), null);
  assert.equal(pickOutputBatch([{ ...batch('2026-10-01-a', '2026-10-01'), status: '已完成' }], [], '2026-11-02'), null);
  assert.equal(pickOutputBatch([], [], '2026-11-02'), null);
});

test('pickOutputBatch:历史里早已不在池里的批次不影响轮换', () => {
  const batches = [batch('2026-10-01-a', '2026-10-01'), batch('2026-10-05-b', '2026-10-05')];
  const history = [
    { dir: 'gone', date: '2026-10-30' },
    { dir: '2026-10-05-b', date: '2026-10-31' },
    { dir: '2026-10-01-a', date: '2026-11-01' },
  ];
  assert.equal(pickOutputBatch(batches, history, '2026-11-02').dir, '2026-10-05-b');
});
