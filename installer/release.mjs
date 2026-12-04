// Release Pi Friendly to every install: bundle, pin, bump, sign, package.
//
//   node installer/release.mjs /path/to/pi-friendly [--dry-run] [--package OUT_DIR]
//
// The signing key comes from PI_UPDATE_SIGNING_KEY_FILE or ~/.secrets/pi-update-signing-key.pem.
// Nothing is pushed: the script prints the exact git/deploy commands for the end of the run.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const args = process.argv.slice(2);
const dry = args.includes('--dry-run');
const packageIndex = args.indexOf('--package');
const packageOut = packageIndex >= 0 ? args[packageIndex + 1] : null;
const packageValueIndex = packageIndex >= 0 ? packageIndex + 1 : -1;
const repository = args.find((a, i) => !a.startsWith('--') && i !== packageValueIndex);
if (!repository) throw Error('Pass the pi-friendly checkout: node installer/release.mjs /path/to/pi-friendly [--dry-run] [--package OUT]');

const keyFile = process.env.PI_UPDATE_SIGNING_KEY_FILE || path.join(os.homedir(), '.secrets', 'pi-update-signing-key.pem');
const run = (command, commandArgs, options = {}) => {
  console.log('$', command, commandArgs.join(' '));
  if (dry) return '';
  return execFileSync(command, commandArgs, {cwd: root, stdio: ['ignore', 'inherit', 'inherit'], encoding: 'utf8', ...options}) || '';
};
const readJSON = async file => JSON.parse(await fs.readFile(path.join(root, file), 'utf8'));
const write = (file, data) => dry ? console.log('write', file) : fs.writeFile(path.join(root, file), data);
const lines = text => text.split(String.fromCharCode(10));

const dirty = execFileSync('git', ['-C', repository, 'status', '--porcelain', '--untracked-files=no'], {encoding: 'utf8'}).trim();
const untracked = lines(execFileSync('git', ['-C', repository, 'status', '--porcelain', '--untracked-files=all'], {encoding: 'utf8'})).filter(line => line.startsWith('??'));
if (untracked.length) console.log(`note: ${untracked.length} untracked path(s) stay out of the payload, e.g. ${untracked[0].slice(3)}`);
if (dirty) throw Error(`pi-friendly checkout has uncommitted changes:${String.fromCharCode(10)}${dirty}${String.fromCharCode(10)}Commit or stash them: the payload is built from a committed revision.`);

await fs.access(keyFile).catch(() => { throw Error(`Signing key not found at ${keyFile} (set PI_UPDATE_SIGNING_KEY_FILE).`); });

const friendly = JSON.parse(await fs.readFile(path.join(repository, 'package.json'), 'utf8'));
const revision = execFileSync('git', ['-C', repository, 'rev-parse', 'HEAD'], {encoding: 'utf8'}).trim();
const pkg = await readJSON('package.json');
const previous = pkg.version;
const [major, minor, patch] = previous.split('.').map(Number);
const version = `${major}.${minor}.${patch + 1}`;
const channel = JSON.parse(Buffer.from((await readJSON('updates/stable.json')).payload, 'base64').toString());
const sequence = channel.sequence + 1;
console.log(`Pi Friendly ${friendly.version} @ ${revision.slice(0, 7)} -> AI DIY ${version}, channel sequence ${sequence}`);

run('node', ['installer/bundle-friendly.mjs', repository, revision]);
const bundle = await readJSON('installer/pi-friendly/bundle.json');
if (bundle.version !== friendly.version) throw Error(`Bundled ${bundle.version}, expected ${friendly.version}`);
run('git', ['add', '-A', 'installer/pi-friendly']);
run('git', ['commit', '-q', '-m', `Bundle Pi Friendly ${bundle.version}`]);
const payloadRevision = dry ? '<payload-sha>' : execFileSync('git', ['rev-parse', 'HEAD'], {encoding: 'utf8'}).trim();

pkg.version = version;
await write('package.json', JSON.stringify(pkg, null, 2) + String.fromCharCode(10));
for (const file of ['i.ps1', 'README.md']) {
  const text = await fs.readFile(path.join(root, file), 'utf8');
  await write(file, text.split(`v${previous}`).join(`v${version}`));
}
run('node', ['installer/pin-payload.mjs', payloadRevision]);
run('git', ['add', '-A']);
run('git', ['commit', '-q', '-m', `Release AI DIY ${version} with Pi Friendly ${bundle.version}`]);
if (!dry) {
  execFileSync('git', ['tag', '-f', `v${version}`], {cwd: root, stdio: 'inherit'});
  console.log(`tagged v${version}`);
}
run('node', ['installer/sign-update.mjs', payloadRevision, String(sequence)], {env: {...process.env, PI_UPDATE_SIGNING_KEY_FILE: keyFile}});
run('git', ['add', 'updates/stable.json']);
run('git', ['commit', '-q', '-m', `Publish Pi Friendly ${bundle.version} auto-update`]);
if (packageOut) run('node', [path.join(root, '../../deploy/production/package-installer.mjs'), packageOut, root]);

console.log(`
Payload  : ${payloadRevision}
Release  : AI DIY ${version}, tag v${version}
Channel  : sequence ${sequence}, Pi Friendly ${bundle.version}

Осталось:
  git push origin main && git push origin refs/tags/v${version}
  ${packageOut ? `выложить "${packageOut}" на сервер в каталог инсталлятора` : 'node deploy/production/package-installer.mjs OUT'}
  перезапустить бота на сервере: без рестарта он отдаёт прежний install.ps1 из памяти
`);
