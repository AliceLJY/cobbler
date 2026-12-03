import { mkdir, readFile, writeFile, rename, readdir, unlink } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { join, dirname } from 'node:path';

export async function readJSON(file, fallback) {
  try { return JSON.parse(await readFile(file, 'utf8')); } catch { return fallback; }
}

// 临时文件名带 pid + 随机后缀:两个写者(同进程或跨进程)不再共用同一个 .tmp,
// 所以不会互相截断写出半截 JSON,也不会一个 rename 走另一个的临时文件。
async function writeAtomicNow(file, obj) {
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify(obj, null, 2));
    await rename(tmp, file);
  } catch (e) {
    await unlink(tmp).catch(() => {});
    throw e;
  }
}

// 同一进程内对同一文件的写 / 读-改-写按路径排队。跨进程不加锁:
// 两个进程的读-改-写仍可能后写覆盖先写(不报错、不损坏,但可能丢更新)。
const queues = new Map();
function serialize(file, fn) {
  const prev = queues.get(file) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.catch(() => {});
  queues.set(file, tail);
  tail.then(() => { if (queues.get(file) === tail) queues.delete(file); });
  return run;
}

export function writeJSONAtomic(file, obj) {
  return serialize(file, () => writeAtomicNow(file, obj));
}

export const readState = (d) => readJSON(join(d, 'state.json'), null);
export const writeState = (d, s) => writeJSONAtomic(join(d, 'state.json'), s);
export const writeCard = (d, c) => writeJSONAtomic(join(d, 'cards', `${c.date}.json`), c);
export const readCardByDate = (d, date) => readJSON(join(d, 'cards', `${date}.json`), null);

export async function listCards(dataDir, limit = 30) {
  let names = [];
  try { names = await readdir(join(dataDir, 'cards')); } catch { return []; }
  const dates = names.filter((n) => n.endsWith('.json')).sort().reverse().slice(0, limit);
  const cards = [];
  for (const n of dates) cards.push(await readJSON(join(dataDir, 'cards', n), null));
  return cards.filter(Boolean);
}

export function appendHeartbeat(dataDir, iso) {
  const file = join(dataDir, 'heartbeats.json');
  return serialize(file, async () => {
    const arr = await readJSON(file, []);
    arr.push(iso);
    await writeAtomicNow(file, arr.slice(-100));
  });
}
