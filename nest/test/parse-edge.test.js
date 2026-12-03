// 输入不规整时的解析(2026-12 补测):learnings 表格的空文件、缺列、CRLF、中英混排、超长行;
// git 历史的空仓库、提交说明里带 tab、作者大小写、7 天窗口边界、未来日期的提交。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { parseLearningsFile, loadLearnings } from '../lib/parse-learnings.js';
import { scanGit } from '../lib/scan-git.js';

// ── parse-learnings ──
test('parseLearningsFile:空文本 / 只有标题与表头 / 只有空行 → 空数组', () => {
  assert.deepEqual(parseLearningsFile('', 2026), []);
  assert.deepEqual(parseLearningsFile('\n\n\n', 2026), []);
  assert.deepEqual(parseLearningsFile('# 2026-06\n\n| # | 日期 | 来源 | 主题 | 分类 |\n|---|---|---|---|---|\n', 2026), []);
});

test('parseLearningsFile:Windows 换行(CRLF)不把 \\r 带进字段', () => {
  const items = parseLearningsFile('| 1 | 06-01 | src | topic | cat |\r\n| 2 | 06-02 | s2 | t2 | c2 |\r\n', 2026);
  assert.equal(items.length, 2);
  assert.deepEqual(items[1], { date: '2026-06-02', kind: 'learning', title: 's2', detail: 't2' });
  assert.ok(!JSON.stringify(items).includes('\\r'));
});

test('parseLearningsFile:只有 # 和日期、缺来源 / 主题列的残行跳过,不影响前后正常行', () => {
  const text = [
    '| 1 | 06-01 | src | topic | cat |',
    '| 2 | 06-02 |',
    '| 3 | 06-03 | 只有来源 |',
    '| 4 | 06-04 | src4 | topic4 | cat4 |',
  ].join('\n');
  const items = parseLearningsFile(text, 2026);
  assert.deepEqual(items.map((i) => i.date), ['2026-06-01', '2026-06-04']);
});

test('parseLearningsFile:主题里带 | 时合并中段;全角 ｜ 不当分隔符;中英混排原样保留', () => {
  const text = '| 7 | 06-07 | OpenAI/codex(GitHub,12k★) | 看它的 sandbox | 权限模型 ｜ 备注 | borrow-audit / agent |';
  const [it] = parseLearningsFile(text, 2026);
  assert.equal(it.title, 'OpenAI/codex(GitHub,12k★)');
  assert.equal(it.detail, '看它的 sandbox | 权限模型 ｜ 备注');
});

test('parseLearningsFile:一行 2 万字的超长主题照样解析,不截断', () => {
  const long = '长'.repeat(20000);
  const [it] = parseLearningsFile(`| 1 | 06-01 | src | ${long} | cat |`, 2026);
  assert.equal(it.detail.length, 20000);
});

test('parseLearningsFile:序号与日期周围多空格、个位数日期补零的写法都认', () => {
  const items = parseLearningsFile('|   12   |   06-09   | a | b | c |', 2026);
  assert.equal(items[0].date, '2026-06-09');
});

test('loadLearnings:目录不存在 → 空;空文件不报错;文件名不是 YYYY-MM.md 的不读;按文件名的年份拼日期', async () => {
  assert.deepEqual(await loadLearnings('/nonexistent/learnings-dir'), []);
  const dir = await mkdtemp(join(tmpdir(), 'learn-edge-'));
  await writeFile(join(dir, '2026-07.md'), '');
  await writeFile(join(dir, '2026-7.md'), '| 1 | 07-01 | x | y | z |\n');
  await writeFile(join(dir, '2025-12.md'), '| 1 | 12-31 | 去年 | 跨年 | z |\n');
  await writeFile(join(dir, '2026-01.md'), '| 1 | 01-01 | 今年 | 元旦 | z |\n');
  const items = await loadLearnings(dir);
  assert.deepEqual(items.map((i) => i.date), ['2025-12-31', '2026-01-01']);
});

// ── scan-git ──
function git(cwd, args, dateISO, who = ['t@t', 't']) {
  execFileSync('git', ['-c', `user.email=${who[0]}`, '-c', `user.name=${who[1]}`, '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    env: { ...process.env, GIT_AUTHOR_DATE: `${dateISO}T12:00:00`, GIT_COMMITTER_DATE: `${dateISO}T12:00:00` },
    stdio: 'pipe',
  });
}
async function repoWith(root, name, commits) {
  const repo = join(root, name);
  await mkdir(repo);
  git(repo, ['init', '-q', '-b', 'main'], '2026-01-01');
  let n = 0;
  for (const [date, msg, who] of commits) {
    await writeFile(join(repo, 'f.txt'), String(n++));
    git(repo, ['add', '.'], date, who);
    git(repo, ['commit', '-q', '-m', msg], date, who);
  }
  return repo;
}

test('scanGit:projectsDir 不存在 → 零信号;没有任何提交的空仓库跳过不报错', async () => {
  assert.deepEqual(await scanGit('/nonexistent/projects', '2026-07-02'), { commits7d: 0, lastCommitDate: null, items: [] });
  const root = await mkdtemp(join(tmpdir(), 'proj-edge-'));
  await mkdir(join(root, 'empty'));
  git(join(root, 'empty'), ['init', '-q', '-b', 'main'], '2026-01-01');
  await repoWith(root, 'real', [['2026-07-01', 'one']]);
  const r = await scanGit(root, '2026-07-02');
  assert.equal(r.items.length, 1);
  assert.equal(r.items[0].detail, 'real');
});

test('scanGit:提交说明里带 tab、中英混排、emoji 都原样进标题', async () => {
  const root = await mkdtemp(join(tmpdir(), 'proj-edge-'));
  await repoWith(root, 'r', [['2026-07-01', 'fix:\t修好 tab 🎉 and more']]);
  const r = await scanGit(root, '2026-07-02');
  assert.equal(r.items[0].title, 'fix:\t修好 tab 🎉 and more');
});

test('scanGit:作者邮箱 / 名字比较不分大小写;只给名字也能过滤', async () => {
  const root = await mkdtemp(join(tmpdir(), 'proj-edge-'));
  await repoWith(root, 'r', [
    ['2026-07-01', 'mine', ['Alice@Example.COM', 'AliceLJY']],
    ['2026-07-01', 'theirs', ['bob@example.com', 'Bob']],
  ]);
  const byEmail = await scanGit(root, '2026-07-02', { authors: { email: 'alice@example.com' } });
  assert.deepEqual(byEmail.items.map((i) => i.title), ['mine']);
  const byName = await scanGit(root, '2026-07-02', { authors: { name: 'aliceljy' } });
  assert.deepEqual(byName.items.map((i) => i.title), ['mine']);
});

test('scanGit:commits7d 只数 0–6 天前;7 天前与未来日期都不数,未来日期仍会抬高 lastCommitDate', async () => {
  const root = await mkdtemp(join(tmpdir(), 'proj-edge-'));
  await repoWith(root, 'r', [
    ['2026-11-23', 'seven days ago (Mon)'],
    ['2026-11-24', 'six days ago (Tue)'],
    ['2026-11-30', 'today (Mon)'],
    ['2026-12-02', 'future'],
  ]);
  const r = await scanGit(root, '2026-11-30');
  assert.equal(r.commits7d, 2);
  assert.equal(r.items.length, 4);
  assert.equal(r.lastCommitDate, '2026-12-02');
});

test('scanGit:多仓库的提交汇总,lastCommitDate 取所有仓库里最新的', async () => {
  const root = await mkdtemp(join(tmpdir(), 'proj-edge-'));
  await repoWith(root, 'a', [['2026-06-01', 'a1'], ['2026-06-28', 'a2']]);
  await repoWith(root, 'b', [['2026-07-01', 'b1']]);
  await writeFile(join(root, 'loose-file.txt'), 'not a repo');
  const r = await scanGit(root, '2026-07-02');
  assert.equal(r.items.length, 3);
  assert.equal(r.lastCommitDate, '2026-07-01');
  assert.equal(r.commits7d, 2);
});
