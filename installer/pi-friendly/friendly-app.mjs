/**
 * Готовое приложение: открыть его и положить ярлык на рабочий стол.
 *
 * Раньше сборка заканчивалась текстом с кодом в чате, а человеку нужно другое:
 * приложение на экране и значок на рабочем столе, на который можно нажать позже.
 * Модуль чистый по максимуму: пути, содержимое ярлыка и выбор команды проверяются
 * тестами, а запуск браузера подменяется в тестах на пустую функцию.
 */
import { spawn } from 'node:child_process';
import { chmod, mkdir, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/** Открываем только страницы: это приложение человека, а не произвольный файл. */
export const APP_FILE = /\.html?$/i;
const MAX_TITLE = 60;

/** Имя ярлыка: без запрещённых в файловой системе символов, но с кириллицей. */
export function appTitle(name, file) {
  const raw = String(name || '')
    .trim()
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const fallback = String(file || '')
    .replace(/^.*[\\/]/, '')
    .replace(/\.html?$/i, '')
    .trim();
  const title = raw || fallback || 'Приложение';
  return title.length > MAX_TITLE ? title.slice(0, MAX_TITLE).trim() : title;
}

/** Папка рабочего стола: на Windows её иногда переносит OneDrive, на Linux — XDG. */
export function desktopCandidates({ platform = process.platform, home = homedir(), env = process.env } = {}) {
  const folders = platform === 'win32' ? ['Desktop', 'Рабочий стол'] : ['Desktop', 'Рабочий стол', 'Рабочий Стол'];
  const bases = [home];
  if (env.ONEDRIVE) bases.push(env.ONEDRIVE);
  if (env.USERPROFILE) bases.push(env.USERPROFILE);
  const out = [];
  for (const base of bases) for (const folder of folders) out.push(join(base, folder));
  if (platform === 'win32' && env.ONEDRIVE) out.unshift(join(env.ONEDRIVE, 'Desktop'));
  return [...new Set(out)];
}

/** Первая существующая папка рабочего стола; иначе создаём самую вероятную. */
export async function findDesktopDir(options = {}) {
  const candidates = desktopCandidates(options);
  for (const candidate of candidates) {
    try {
      const info = await stat(candidate);
      if (info.isDirectory()) return candidate;
    } catch {}
  }
  const target = candidates[0];
  await mkdir(target, { recursive: true });
  return target;
}

/**
 * Содержимое ярлыка для платформы. Windows — интернет-ярлык, Linux — .desktop,
 * macOS — символическая ссылка на тот же файл (её делает publishApp).
 */
export function shortcutFile({ platform = process.platform, title = 'Приложение', url = '' } = {}) {
  if (!url) throw new Error('Некуда вести ярлык: пустой адрес.');
  if (platform === 'win32')
    return { file: `${title}.url`, content: `[InternetShortcut]\r\nURL=${url}\r\nIconIndex=0\r\n` };
  if (platform === 'linux')
    return {
      file: `${title}.desktop`,
      content:
        '[Desktop Entry]\n' +
        'Type=Application\n' +
        `Name=${title}\n` +
        `Exec=xdg-open "${url}"\n` +
        'Icon=applications-internet\n' +
        'Terminal=false\n' +
        'Categories=Office;\n',
    };
  return { file: `${title}.html`, content: '' };
}

/** Команда открытия файла в программе по умолчанию. */
export function openCommand(file, { platform = process.platform } = {}) {
  if (platform === 'win32') return { command: 'explorer.exe', args: [file] };
  if (platform === 'darwin') return { command: 'open', args: [file] };
  return { command: 'xdg-open', args: [file] };
}

/**
 * Код выхода, который считается успехом.
 * explorer.exe на Windows всегда возвращает 1, даже когда файл открылся, —
 * поэтому «единица» здесь это успех, а не ошибка.
 */
export function openSucceeded(code, { platform = process.platform } = {}) {
  if (platform === 'win32') return code === 0 || code === 1;
  return code === 0;
}

/** Запуск не блокирует ответ: браузер может работать сколько угодно. */
export function openFile(file, { platform = process.platform, launch = spawn, timeout = 10000 } = {}) {
  const { command, args } = openCommand(file, { platform });
  return new Promise((done) => {
    let child;
    try {
      child = launch(command, args, { windowsHide: true, stdio: 'ignore', detached: true });
    } catch (error) {
      done({ ok: false, error: error.message });
      return;
    }
    let timer;
    const finish = (value) => {
      clearTimeout(timer);
      child?.unref?.();
      done(value);
    };
    timer = setTimeout(() => finish({ ok: true }), timeout);
    timer.unref?.();
    child.once('error', (error) => finish({ ok: false, error: error.message }));
    child.once('exit', (code) =>
      openSucceeded(code, { platform })
        ? finish({ ok: true })
        : finish({ ok: false, error: `Код выхода ${code}` }),
    );
  });
}

/** Существующий файл страницы внутри проекта: ../ и чужие типы не проходят. */
export async function resolveAppFile(file, { cwd = process.cwd() } = {}) {
  const raw = String(file || '').trim();
  if (!raw) throw new Error('Не указан файл приложения.');
  const target = isAbsolute(raw) ? resolve(raw) : resolve(cwd, raw);
  if (!APP_FILE.test(target)) throw new Error('Приложение должно быть HTML-файлом.');
  let info;
  try {
    info = await stat(target);
  } catch {
    throw new Error('Файл приложения не найден.');
  }
  if (!info.isFile()) throw new Error('Нужен файл приложения, а не папка.');
  return { path: target, name: basename(target), url: pathToFileURL(target).href };
}

async function writeShortcut({ dir, platform, title, url, target, write = writeFile }) {
  const shortcut = shortcutFile({ platform, title, url });
  const path = join(dir, shortcut.file);
  try {
    await unlink(path);
  } catch {}
  if (platform === 'darwin') {
    await symlink(target, path);
    return path;
  }
  await write(path, shortcut.content, { encoding: 'utf8' });
  if (platform === 'linux') {
    try {
      await chmod(path, 0o755);
    } catch {}
  }
  return path;
}

/**
 * Открыть приложение и положить ярлык на рабочий стол.
 * Если ярлык не получился, приложение всё равно открыто: об этом честно сообщаем.
 */
export async function publishApp({
  file,
  name = '',
  cwd = process.cwd(),
  platform = process.platform,
  home = homedir(),
  env = process.env,
  launch = spawn,
  write = writeFile,
} = {}) {
  const app = await resolveAppFile(file, { cwd });
  const title = appTitle(name, app.name);
  const opened = await openFile(app.path, { platform, launch });
  let shortcut = null;
  let shortcutError = '';
  try {
    const dir = await findDesktopDir({ platform, home, env });
    shortcut = await writeShortcut({ dir, platform, title, url: app.url, target: app.path, write });
  } catch (error) {
    shortcutError = error.message;
  }
  const message = opened.ok
    ? shortcut
      ? `Приложение «${title}» открыто в браузере. Ярлык «${title}» лежит на рабочем столе.`
      : `Приложение «${title}» открыто в браузере. Ярлык на рабочий стол положить не удалось: ${shortcutError}`
    : `Ярлык «${title}» лежит на рабочем столе, но браузер открыть не удалось: ${opened.error}`;
  return {
    path: app.path,
    url: app.url,
    title,
    opened: opened.ok,
    shortcut,
    shortcutDir: shortcut ? shortcut.replace(/[\\/][^\\/]+$/, '') : '',
    message,
  };
}
