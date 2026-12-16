import { readFileSync, copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, verify } from 'node:crypto';
import config from '../src-tauri/tauri.conf.json';
import { version } from '../package.json';

// Verify the prehashed Ed25519 signature against the public key embedded in the app.
export function verifyPackage(bytes: Buffer, signature: string, publicKey: string) {
  const decode = (s: string) => Buffer.from(Buffer.from(s, 'base64').toString().split(/\r?\n/)[1] || '', 'base64');
  const key = decode(publicKey);
  const sig = decode(signature);
  if (key.length !== 42 || sig.length !== 74 || sig.toString('ascii', 0, 2) !== 'ED'
      || !sig.subarray(2, 10).equals(key.subarray(2, 10))) throw Error('Unexpected signing key or signature format');
  const der = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), key.subarray(10)]);
  if (!verify(null, createHash('blake2b512').update(bytes).digest(), { key: der, format: 'der', type: 'spki' }, sig.subarray(10))) {
    throw Error('Invalid update package signature');
  }
}

export function makeManifest(root: string, out: string, tag: string, required: string[]) {
  if (config.version !== version || tag !== 'v' + version) throw Error('Tag and app versions must match');
  const platforms: Record<string, { signature: string; url: string }> = {};
  mkdirSync(out, { recursive: true });
  for (const name of new Bun.Glob('**/*.sig').scanSync({ cwd: root, onlyFiles: true })) {
    const file = name.slice(0, -4).replaceAll('\\', '/');
    let target: string, suffix: string;
    if (file.endsWith('-setup.exe')) { target = 'windows-x86_64'; suffix = '-setup.exe'; }
    else if (file.endsWith('.app.tar.gz')) {
      const arch = file.match(/(?:^|\/)alisa-macos-(aarch64|x86_64)\//)?.[1];
      if (!arch) throw Error('Place the signed Mac bundle under alisa-macos-aarch64 or alisa-macos-x86_64');
      target = 'darwin-' + arch;
      suffix = '.app.tar.gz';
    } else if (file.endsWith('.AppImage')) { target = 'linux-x86_64-appimage'; suffix = '.AppImage'; }
    else continue;
    if (platforms[target]) throw Error('Duplicate target ' + target);
    const src = join(root, file);
    const signature = readFileSync(src + '.sig', 'utf8').trim();
    verifyPackage(readFileSync(src), signature, config.plugins.updater.pubkey);
    const asset = 'Alisa-Studio-' + version + '-' + target + suffix;
    copyFileSync(src, join(out, asset));
    copyFileSync(src + '.sig', join(out, asset + '.sig'));
    platforms[target] = { signature, url: 'https://github.com/KCCHDEV/project-alisa-studio/releases/download/' + tag + '/' + asset };
  }
  for (const target of required) if (!platforms[target]) throw Error('Missing signed build for ' + target);
  const manifest = { version, notes: readFileSync('RELEASE_NOTES.md', 'utf8').trim(), pub_date: new Date().toISOString(), platforms };
  writeFileSync(join(out, 'latest.json'), JSON.stringify(manifest, null, 2) + '\n');
  return manifest;
}

if (import.meta.main) {
  const [, , root, out, tag, ...targets] = Bun.argv;
  if (!targets.length) throw Error('Provide the required release targets');
  console.log(Object.keys(makeManifest(root, out, tag, targets).platforms));
}
