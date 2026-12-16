import { createHash } from 'node:crypto';
import { appendFileSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { version } from '../package.json';
import config from '../src-tauri/tauri.conf.json';

const platforms = [
  { platform: 'windows-x64', os: 'windows-latest', bundles: 'nsis,msi', files: ['-setup.exe', '.msi'] },
  { platform: 'macos-aarch64', os: 'macos-15', bundles: 'app,dmg', files: ['.dmg'] },
  { platform: 'macos-x86_64', os: 'macos-15-intel', bundles: 'app,dmg', files: ['.dmg'] },
  { platform: 'linux-x64', os: 'ubuntu-24.04', bundles: 'deb,appimage', files: ['.deb', '.AppImage'] },
];

export function buildMatrix(selection = 'all') {
  const include = platforms.filter(p => selection === 'all' || p.platform === selection);
  if (!include.length) throw Error('Unknown platform ' + selection);
  return { include: include.map(({ platform, os, bundles }) => ({ platform, os, bundles })) };
}

export function collect(platform: string, signed: boolean, root = 'src-tauri/target/release/bundle', out = 'artifacts') {
  const target = platforms.find(p => p.platform === platform);
  if (!target) throw Error('Unknown platform ' + platform);
  if (platform.startsWith('macos-') && platform !== (process.arch === 'arm64' ? 'macos-aarch64' : 'macos-x86_64')) {
    throw Error('Mac runner architecture mismatch');
  }
  const suffixes = [...target.files];
  if (signed) {
    if (platform.startsWith('macos-')) suffixes.push('.app.tar.gz', '.app.tar.gz.sig');
    else suffixes.push(platform === 'linux-x64' ? '.AppImage.sig' : '-setup.exe.sig');
  }
  mkdirSync(out, { recursive: true });
  const checksums = suffixes.map(suffix => {
    const matches = [...new Bun.Glob('**/*' + suffix).scanSync({ cwd: root, onlyFiles: true })]
      .filter(f => !f.replaceAll('\\', '/').includes('.app/'));
    if (matches.length !== 1) throw Error('Expected a single ' + suffix + ' in ' + root + ', found ' + matches.length);
    const name = 'Alisa-Studio-' + version + '-' + platform + suffix;
    const file = join(out, name);
    copyFileSync(join(root, matches[0]), file);
    return createHash('sha256').update(readFileSync(file)).digest('hex') + '  ' + name;
  });
  writeFileSync(join(out, 'SHA256SUMS.txt'), checksums.join('\n') + '\n');
}

if (import.meta.main) {
  if (config.version !== version) throw Error('Tauri and package versions differ');
  const [mode, platform] = Bun.argv.slice(2);
  const release = process.env.GITHUB_EVENT_NAME === 'push' && process.env.GITHUB_REF?.startsWith('refs/tags/v');
  if (release && process.env.GITHUB_REF !== 'refs/tags/v' + version) throw Error('Tag must match v' + version);
  if (mode === 'matrix') {
    const matrix = buildMatrix(release ? 'all' : platform);
    appendFileSync(process.env.GITHUB_OUTPUT!, 'matrix=' + JSON.stringify(matrix) + '\n');
  } else if (mode === 'collect') collect(platform, !!release);
  else throw Error('Expected matrix or collect');
}
