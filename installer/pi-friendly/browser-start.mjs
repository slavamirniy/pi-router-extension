import {spawn} from 'node:child_process';

export function canAutoOpen({mode, reason, platform = process.platform, env = process.env,
  tty = process.stdin.isTTY && process.stdout.isTTY}) {
  if (mode !== 'tui' || reason !== 'startup' || !tty || env.PI_FRIENDLY_AUTO_WEB === '0' ||
      env.PI_FRIENDLY_WEB_CHILD === '1' || env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY ||
      (env.CI && env.CI !== 'false') || env.TERM === 'dumb') return false;
  if (platform === 'win32') return env.SESSIONNAME?.toLowerCase() !== 'services';
  if (platform === 'darwin') return true;
  return platform === 'linux' && Boolean(env.WAYLAND_DISPLAY || env.DISPLAY);
}

// Some xdg-open handlers stay alive as long as the browser. The page itself
// confirms opening via the existing authenticated handshake.
export async function launchBrowser(url, ready, {platform = process.platform, launch = spawn, timeout = 15000} = {}) {
  const command = platform === 'win32' ? 'rundll32.exe' : platform === 'darwin' ? 'open' : 'xdg-open';
  const args = platform === 'win32' ? ['url.dll,FileProtocolHandler', url] : [url];
  const child = launch(command, args, {windowsHide:true, stdio:'ignore'});
  let timer;
  const failure = new Error('Браузер не открыл приложение. Можно продолжить в терминале.');
  try {
    await Promise.race([ready.then(ok => { if (!ok) throw failure; }), new Promise((_, reject) => {
      child.once('error', () => reject(failure));
      child.once('exit', code => { if (code !== 0) reject(failure); });
      timer = setTimeout(() => reject(failure), timeout);
      child.unref();
    })]);
  } finally { clearTimeout(timer); }
}

// Окно консоли принадлежит самому процессу pi, поэтому «открыть браузер без
// консоли» — это не про запуск браузера, а про скрытие уже открытого окна.
// На Windows это поведение по умолчанию: браузер уже показывает чат, а консоль
// с той же перепиской только мешает. Вернуть скрытое окно нельзя, поэтому
// остаётся выключатель PI_FRIENDLY_HIDE_CONSOLE=0. Запуск из Windows Terminal
// или из службы своего окна не имеет — там скрывать нечего.
export function wantsHiddenConsole({platform = process.platform, env = process.env} = {}) {
  return platform === 'win32' && env.PI_FRIENDLY_HIDE_CONSOLE !== '0' && !env.PI_FRIENDLY_WEB_CHILD;
}

const HIDE_SCRIPT = [
  "$sig='[DllImport(\"kernel32.dll\")]public static extern IntPtr GetConsoleWindow();[DllImport(\"user32.dll\")]public static extern bool ShowWindow(IntPtr h,int c);'",
  "$t=Add-Type -MemberDefinition $sig -Name C -Namespace F -PassThru",
  "$h=$t::GetConsoleWindow()",
  "if($h -ne [IntPtr]::Zero){[void]$t::ShowWindow($h,0)}",
].join(';');

// Best effort: политики PowerShell или отсутствие user32 просто оставляют окно.
export function hideConsole({platform = process.platform, launch = spawn, timeout = 8000} = {}) {
  if (platform !== 'win32') return Promise.resolve(false);
  return new Promise(resolve => {
    let child;
    try {
      child = launch('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', HIDE_SCRIPT], {windowsHide: true, stdio: 'ignore'});
    } catch { resolve(false); return; }
    const done = value => { clearTimeout(timer); resolve(value); };
    const timer = setTimeout(() => { try { child.kill(); } catch {} done(false); }, timeout);
    timer.unref?.();
    child.once('error', () => done(false));
    child.once('exit', code => done(code === 0));
  });
}

