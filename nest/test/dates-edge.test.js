// 日期边界(2026-12 补测):跨月、跨年、闰年、时区零点前后,以及「本周」的滚动 7 天窗口。
// 注意:本仓没有按自然周(周一到周日)算的逻辑,collect.js 的 learningsThisWeek 与 scan-git 的
// commits7d 都是「今天往前 0–6 天」。下面用周一 / 周日的日子钉住这个窗口,防止哪天被悄悄改成自然周。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { localDateISO, previousDateISO, diffDays, relTime } from '../lib/dates.js';
import { collect } from '../collect.js';

async function withTZ(tz, fn) {
  const prev = process.env.TZ;
  process.env.TZ = tz;
  try { return await fn(); } finally {
    if (prev === undefined) delete process.env.TZ; else process.env.TZ = prev;
  }
}

test('localDateISO:同一个 UTC 时刻,在零点前后的时区里落到不同的日历日(含跨年)', async () => {
  const instant = new Date('2026-12-31T16:30:00Z'); // 东八区已是 2027-01-01 00:30
  await withTZ('Asia/Shanghai', () => assert.equal(localDateISO(instant), '2027-01-01'));
  await withTZ('Asia/Singapore', () => assert.equal(localDateISO(instant), '2027-01-01'));
  await withTZ('UTC', () => assert.equal(localDateISO(instant), '2026-12-31'));
  // 零点前一分钟 / 零点整
  await withTZ('Asia/Shanghai', () => {
    assert.equal(localDateISO(new Date('2026-02-28T15:59:00Z')), '2026-02-28');
    assert.equal(localDateISO(new Date('2026-02-28T16:00:00Z')), '2026-03-01'); // 2026 不是闰年
    assert.equal(localDateISO(new Date('2028-02-28T16:00:00Z')), '2028-02-29'); // 2028 是闰年
  });
  await withTZ('America/Los_Angeles', () => {
    assert.equal(localDateISO(new Date('2027-01-01T07:59:00Z')), '2026-12-31');
    assert.equal(localDateISO(new Date('2027-01-01T08:00:00Z')), '2027-01-01');
  });
});

test('previousDateISO:世纪年闰年规则(2000 闰、2100 不闰),月初一律回到上月最后一天', () => {
  assert.equal(previousDateISO('2000-03-01'), '2000-02-29');
  assert.equal(previousDateISO('2100-03-01'), '2100-02-28');
  assert.equal(previousDateISO('2026-05-01'), '2026-04-30');
  assert.equal(previousDateISO('2026-08-01'), '2026-07-31');
  assert.equal(previousDateISO('2027-01-01'), '2026-12-31');
});

test('previousDateISO / diffDays 不受宿主时区与夏令时切换影响', async () => {
  // 美东 2026-03-08 凌晨拨快一小时、2026-11-01 拨回:按本地午夜相减会差出 23/25 小时
  await withTZ('America/New_York', () => {
    assert.equal(previousDateISO('2026-03-09'), '2026-03-08');
    assert.equal(previousDateISO('2026-11-02'), '2026-11-01');
    assert.equal(diffDays('2026-03-07', '2026-03-09'), 2);
    assert.equal(diffDays('2026-10-31', '2026-11-02'), 2);
  });
  await withTZ('Pacific/Kiritimati', () => assert.equal(previousDateISO('2026-01-01'), '2025-12-31')); // UTC+14
  await withTZ('Pacific/Pago_Pago', () => assert.equal(previousDateISO('2026-01-01'), '2025-12-31')); // UTC-11
});

test('diffDays:跨闰日、跨年、跨整年', () => {
  assert.equal(diffDays('2024-02-28', '2024-03-01'), 2);
  assert.equal(diffDays('2026-02-28', '2026-03-01'), 1);
  assert.equal(diffDays('2026-12-31', '2027-01-01'), 1);
  assert.equal(diffDays('2024-01-01', '2025-01-01'), 366);
  assert.equal(diffDays('2025-01-01', '2026-01-01'), 365);
  assert.equal(diffDays('2026-07-02', '2026-07-01'), -1); // 反方向是负数,调用方靠这个排除「未来」
});

test('relTime:跨年的「每月的今天」按月数算,整年才说「年」', () => {
  assert.equal(relTime('2025-12-05', '2026-01-05'), '1 个月前的今天');
  assert.equal(relTime('2025-11-05', '2026-01-05'), '2 个月前的今天');
  assert.equal(relTime('2024-01-05', '2026-01-05'), '2 年前的今天');
  assert.equal(relTime('2025-01-05', '2026-03-05'), '14 个月前的今天');
  // 月底:31 号只在有 31 号的月份对得上,跨过 2 月不出错
  assert.equal(relTime('2026-01-31', '2026-03-31'), '2 个月前的今天');
  // 闰日:2024-02-29 到 2025-02-28 不是「同日」,按天数说
  assert.equal(relTime('2024-02-29', '2025-02-28'), '365 天前');
  assert.equal(relTime('2024-02-29', '2028-02-29'), '4 年前的今天');
});

async function weekFixture() {
  const root = await mkdtemp(join(tmpdir(), 'week-'));
  const learningsDir = join(root, 'learnings');
  const projectsDir = join(root, 'projects');
  const dataDir = join(root, 'data');
  await mkdir(learningsDir); await mkdir(projectsDir); await mkdir(dataDir);
  return { learningsDir, projectsDir, dataDir };
}
const NOBODY = { email: 'nobody@example.test', name: 'Nobody' };

test('learningsThisWeek 是滚动 7 天:今天周一,昨天周日算、上周二算(第 6 天)、上周一不算(第 7 天)', async () => {
  // 2026-11-30 是周一
  const cases = [
    ['11-29', true],  // 周日,1 天前
    ['11-24', true],  // 上周二,6 天前
    ['11-23', false], // 上周一,7 天前
    ['11-30', true],  // 当天
    ['12-01', false], // 明天(写错日期的未来行)不算本周
  ];
  for (const [mmdd, expected] of cases) {
    const f = await weekFixture();
    const file = mmdd.startsWith('12') ? '2026-12.md' : '2026-11.md';
    await writeFile(join(f.learningsDir, file), `| 1 | ${mmdd} | 来源 | 主题 | cat |\n`);
    const r = await collect({ ...f, todayISO: '2026-11-30', authors: NOBODY });
    assert.equal(r.signals.learningsThisWeek, expected, `${mmdd} → ${expected}`);
  }
});

test('跨年:今天 1 月 1 日,昨天(去年 12-31)的学习记录算「昨天有活动」,也算本周', async () => {
  const f = await weekFixture();
  await writeFile(join(f.learningsDir, '2026-12.md'), '| 1 | 12-31 | 来源 | 跨年那天 | cat |\n');
  const r = await collect({ ...f, todayISO: '2027-01-01', authors: NOBODY });
  assert.equal(r.signals.activityYesterday, true);
  assert.equal(r.signals.learningsThisWeek, true);
  assert.equal(r.signals.lastSignalISO, '2026-12-31');
});

test('心跳按本机时区折成日历日:东八区零点半的心跳算当天,不算前一天', async () => {
  await withTZ('Asia/Shanghai', async () => {
    const f = await weekFixture();
    // 2027-01-01 00:30 CST
    await writeFile(join(f.dataDir, 'heartbeats.json'), JSON.stringify(['2026-12-31T16:30:00.000Z']));
    const today = await collect({ ...f, todayISO: '2027-01-01', authors: NOBODY });
    assert.equal(today.signals.lastHeartbeatISO, '2027-01-01');
    assert.equal(today.signals.activityYesterday, false, '心跳是今天的,不能当成昨天有活动');
    const tomorrow = await collect({ ...f, todayISO: '2027-01-02', authors: NOBODY });
    assert.equal(tomorrow.signals.activityYesterday, true);
  });
});
