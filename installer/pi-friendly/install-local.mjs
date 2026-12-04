#!/usr/bin/env node
// Кладёт это расширение в живую установку pi (~/.pi/agent/extensions/pi-friendly).
//
// Зачем: установка из инсталлятора aipipego.com — «управляемая». В её корне лежит
// встроенная копия 0.14.4, а загрузчик index.ts берёт версию из .updates/versions
// (сейчас в канале 0.17.9). Поэтому копирование web/* и web-server.mjs поверх
// ничего не меняет, а любой повторный `irm ... | iex` снова раскладывает 0.14.4.
// Этот скрипт делает папку обычной копией репозитория: загрузчик, .updates,
// bundle.json, bundled.ts, update.mjs, worker.mjs и trust.mjs не переносятся,
// версия грузится прямо из index.ts.
//
//   node install-local.mjs                  # рабочее дерево (включая незакоммиченное)
//   node install-local.mjs --head           # ровно то, что закоммичено в HEAD
//   node install-local.mjs --if-changed     # молча выйти, если уже актуально
//   node install-local.mjs --quiet          # только ошибки (для запуска из ярлыка)
//   node install-local.mjs --dry-run
//   node install-local.mjs --target=<путь>
import {execFileSync} from 'node:child_process';
import fs from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {existsSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const repo = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const flag = name => args.some(a => a === `--${name}`);
const option = name => args.find(a => a.startsWith(`--${name}=`))?.slice(name.length + 3);

const fromHead = flag('head');
const dryRun = flag('dry-run');
const ifChanged = flag('if-changed');
const quiet = flag('quiet');
const target = path.resolve(option('target') || path.join(os.homedir(), '.pi/agent/extensions/pi-friendly'));
const backups = path.join(os.homedir(), '.pi/agent/backups');
const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
const backup = path.join(backups, `pi-friendly-${stamp}`);
const marker = '.local-install.json';
// Файлы управляемой установки: если они есть, папка не наша, даже когда версия совпала.
const managed = ['bundle.json', 'bundled.ts', 'update.mjs', 'worker.mjs', 'trust.mjs', '.updates'];

const say = (...rest) => { if (!quiet) console.log(...rest); };
const git = (...argv) => execFileSync('git', argv, {cwd: repo, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024});

if (target === repo) throw new Error('Цель совпадает с репозиторием — нечего устанавливать.');

const pkg = JSON.parse(await fs.readFile(path.join(repo, 'package.json'), 'utf8'));
const files = fromHead
  ? git('ls-tree', '-r', '--name-only', '-z', 'HEAD').split('\0').filter(Boolean)
  : git('ls-files', '-co', '--exclude-standard', '-z').split('\0').filter(Boolean);

if (!files.includes('index.ts')) throw new Error('В списке файлов нет index.ts — прерываю.');

// Отпечаток источника: путь + содержимое каждого файла. Считается быстро (~6 МБ).
async function fingerprint(list) {
  const hash = createHash('sha256');
  for (const file of [...list].sort()) {
    hash.update(file).update('\0');
    const source = fromHead
      ? execFileSync('git', ['show', `HEAD:${file}`], {cwd: repo, maxBuffer: 64 * 1024 * 1024})
      : await fs.readFile(path.join(repo, file));
    hash.update(source).update('\0');
  }
  return hash.digest('hex');
}

const hash = await fingerprint(files);
const revision = (() => { try { return git('rev-parse', '--short', 'HEAD').trim(); } catch { return ''; } })();

async function readMarker() {
  try { return JSON.parse(await fs.readFile(path.join(target, marker), 'utf8')); } catch { return null; }
}

const leftovers = managed.filter(name => existsSync(path.join(target, name)));
if (ifChanged && leftovers.length === 0) {
  const seen = await readMarker();
  const sameSource = seen?.source === repo && seen?.mode === (fromHead ? 'head' : 'worktree');
  if (sameSource && seen?.hash === hash && existsSync(path.join(target, 'index.ts'))) {
    say(`Уже актуально: ${seen.version} (${files.length} файлов), ничего не меняю.`);
    process.exit(0);
  }
}

say(`Источник : ${fromHead ? 'HEAD (закоммичено)' : 'рабочее дерево'} — ${pkg.version}${revision ? ` (${revision})` : ''}, ${files.length} файлов`);
say(`Цель     : ${target}`);
if (leftovers.length) say(`Замечено : управляемая установка (${leftovers.join(', ')}) — переустанавливаю`);
if (dryRun) { say('--dry-run: ничего не меняю.'); process.exit(0); }

let replaced = null;
if (existsSync(target)) {
  await fs.mkdir(backups, {recursive: true});
  await fs.cp(target, backup, {recursive: true, force: true});
  replaced = backup;
  say(`Бэкап    : ${backup}`);
  try {
    await fs.rm(target, {recursive: true, force: true, maxRetries: 5, retryDelay: 200});
  } catch (error) {
    throw new Error(`Не удалось очистить ${target}: ${error.code || error.message}. Закройте pi и повторите.`);
  }
}

await fs.mkdir(target, {recursive: true});
for (const file of files) {
  const to = path.join(target, file);
  await fs.mkdir(path.dirname(to), {recursive: true});
  if (fromHead) await fs.writeFile(to, execFileSync('git', ['show', `HEAD:${file}`], {cwd: repo, maxBuffer: 64 * 1024 * 1024}));
  else await fs.copyFile(path.join(repo, file), to);
}

await fs.writeFile(path.join(target, marker), JSON.stringify({
  source: repo, mode: fromHead ? 'head' : 'worktree', revision, version: pkg.version, files: files.length, hash,
}, null, 2) + '\n', 'utf8');

const installed = JSON.parse(await fs.readFile(path.join(target, 'package.json'), 'utf8'));
const stillManaged = managed.filter(name => existsSync(path.join(target, name)));
say(`Готово   : ${installed.version}, ${files.length} файлов, управляемых остатков: ${stillManaged.length}`);
if (replaced) say(`Откат    : удалить "${target}" и вернуть "${replaced}"`);
if (!quiet) console.log('Теперь полностью закройте pi и запустите заново; в браузере откройте новый URL, а не старую вкладку.');
