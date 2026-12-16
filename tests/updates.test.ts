import { expect, test } from 'bun:test';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { verifyPackage, makeManifest } from '../scripts/update-manifest';
import { desktopAPI } from '../src/web/desktop';
import type { DesktopUpdateState } from '../src/web/desktop-types';

test('release verification rejects modified bytes, wrong keys and version mismatches', () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const encode = (data: Buffer) => Buffer.from('untrusted comment: test\n' + data.toString('base64')).toString('base64');
  const key = encode(Buffer.concat([Buffer.from('Ed12345678'), publicKey.export({ format: 'der', type: 'spki' }).subarray(-32)]));
  const bytes = Buffer.from('package');
  const signed = sign(null, createHash('blake2b512').update(bytes).digest(), privateKey);
  const signature = encode(Buffer.concat([Buffer.from('ED12345678'), signed]));
  verifyPackage(bytes, signature, key);
  expect(() => verifyPackage(Buffer.from('changed'), signature, key)).toThrow();
  expect(() => verifyPackage(bytes, signature, 'bad')).toThrow();
  expect(() => makeManifest('.', '.', 'v0.0.0', [])).toThrow();
});

test('update flow waits for verification and explicit restart, and recovers from errors', async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const states: DesktopUpdateState[] = [];
  const calls: string[] = [];
  let fail = true;
  const unsubscribe = desktopAPI.onUpdaterState!(state => states.push(state));
  const callbacks = new Map<number, (m: unknown) => void>();
  const api = {
    transformCallback(fn: (m: unknown) => void) { callbacks.set(1, fn); return 1; },
    unregisterCallback() {},
    async invoke(command: string, args: any) {
      calls.push(command);
      if (command === 'check_update') return { version: '9.0.0', notes: 'New build' };
      if (command === 'download_update') {
        if (fail) throw Error('Invalid signature');
        args.progress.onmessage([100, 200]);
      }
    },
  };
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { __TAURI_INTERNALS__: api } });
  try {
    await desktopAPI.installUpdate!();
    expect(calls).toHaveLength(0);
    await Promise.all([desktopAPI.checkForUpdates!(), desktopAPI.checkForUpdates!()]);
    expect(calls).toHaveLength(1);
    expect((await desktopAPI.downloadUpdate!()).status).toBe('error');
    await desktopAPI.installUpdate!();
    expect(calls).not.toContain('install_update');
    fail = false;
    await desktopAPI.checkForUpdates!();
    expect((await desktopAPI.downloadUpdate!()).status).toBe('downloaded');
    expect(states.some(state => state.percent === 50)).toBe(true);
    await desktopAPI.checkForUpdates!();
    expect(calls.at(-1)).toBe('download_update');
    await desktopAPI.installUpdate!();
    expect(calls.at(-1)).toBe('install_update');
  } finally {
    unsubscribe?.();
    if (previous) Object.defineProperty(globalThis, 'window', previous);
    else Reflect.deleteProperty(globalThis, 'window');
  }
});
