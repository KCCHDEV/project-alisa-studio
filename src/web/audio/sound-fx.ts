const ENABLED = 'alisa_sound_enabled';
const VOLUME = 'alisa_sound_volume';

export type ChimeType = 'start' | 'success' | 'error' | 'click' | 'bubble';

type Note = [frequency: number, offset: number, duration: number];
const chimes: Record<ChimeType, Note[]> = {
  start: [[440, 0, 0.16], [659, 0.08, 0.22]],
  success: [[523, 0, 0.16], [659, 0.07, 0.20], [784, 0.14, 0.26]],
  error: [[440, 0, 0.17], [349, 0.09, 0.27]],
  click: [[587, 0, 0.065]],
  bubble: [[587, 0, 0.09], [784, 0.04, 0.12]],
};
const priorities: Record<ChimeType, number> = { click: 0, bubble: 1, start: 2, success: 3, error: 4 };
let context: AudioContext | undefined;
let master: GainNode | undefined;
let active: { type: ChimeType; gain: GainNode; end: number } | undefined;
let request = 0;
const lastPlayed = new Map<ChimeType, number>();
const settingsListeners = new Set<() => void>();

export function subscribeSoundSettings(listener: () => void): () => void {
  settingsListeners.add(listener);
  return () => { settingsListeners.delete(listener); };
}

function prepareAudio(): AudioContext | undefined {
  if (!context) {
    const Audio = window.AudioContext ||
      (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Audio) return;
    context = new Audio({ latencyHint: 'interactive' });
    master = context.createGain();
    master.gain.value = outputVolume();
    master.connect(context.destination);
  }
  return context;
}

function unlockAudio() {
  try {
    const ctx = prepareAudio();
    if (ctx && ctx.state !== 'running') void ctx.resume().catch(() => undefined);
  } catch { /* Audio may be unavailable in the webview. */ }
}

if (typeof window !== 'undefined') {
  window.addEventListener('pointerdown', unlockAudio, { capture: true, passive: true });
  window.addEventListener('keydown', unlockAudio, { capture: true, passive: true });
}

export function isSoundEnabled(): boolean {
  return typeof window !== 'undefined' && (localStorage.getItem(ENABLED) ?? 'true') === 'true';
}

export function getSoundVolume(): number {
  if (typeof window === 'undefined') return 85;
  const stored = parseInt(localStorage.getItem(VOLUME) ?? '', 10);
  return Number.isFinite(stored) ? Math.max(0, Math.min(100, stored)) : 85;
}

function outputVolume() {
  return isSoundEnabled() ? getSoundVolume() / 100 : 0;
}

function updateVolume() {
  if (!context || !master) return;
  const now = context.currentTime;
  master.gain.setTargetAtTime(outputVolume(), now, 0.018);
}

export function setSoundEnabled(enabled: boolean): void {
  if (typeof window === 'undefined') return;
  localStorage.setItem(ENABLED, String(enabled));
  updateVolume();
  for (const listener of settingsListeners) listener();
}

export function setSoundVolume(volumePercent: number): void {
  if (typeof window === 'undefined' || !Number.isFinite(volumePercent)) return;
  localStorage.setItem(VOLUME, String(Math.max(0, Math.min(100, Math.round(volumePercent)))));
  updateVolume();
  for (const listener of settingsListeners) listener();
}

export function toggleSound(): boolean {
  const enabled = !isSoundEnabled();
  setSoundEnabled(enabled);
  if (enabled) void playChime('click');
  return enabled;
}

export async function playChime(type: ChimeType, options?: { force?: boolean; volume?: number }): Promise<void> {
  if (typeof window === 'undefined' || (!options?.force && !isSoundEnabled())) return;
  const volume = Math.max(0, Math.min(100, options?.volume ?? getSoundVolume())) / 100;
  if (!volume || !Number.isFinite(volume)) return;
  const previous = lastPlayed.get(type) ?? -Infinity;
  if (!options?.force && performance.now() - previous < 240) return;

  try {
    const ctx = prepareAudio();
    if (!ctx || !master) return;
    const id = ++request;
    if (ctx.state !== 'running') {
      if (!options?.force) return;
      await ctx.resume();
      if (id !== request) return;
    }
    if (ctx.state !== 'running') return;

    const now = ctx.currentTime;
    if (active && active.end > now) {
      if (!options?.force && priorities[type] <= priorities[active.type]) return;
      active.gain.gain.setTargetAtTime(0, now, 0.012);
    }

    const voice = ctx.createGain();
    const preview = options?.force || options?.volume !== undefined;
    voice.gain.value = preview ? volume : 1;
    voice.connect(preview ? ctx.destination : master);
    const start = now + 0.012;
    const notes = chimes[type];
    let remaining = notes.length;

    for (const [frequency, offset, duration] of notes) {
      const time = start + offset;
      const oscillator = ctx.createOscillator();
      const envelope = ctx.createGain();
      oscillator.type = type === 'click' ? 'triangle' : 'sine';
      oscillator.frequency.value = frequency;
      envelope.gain.setValueAtTime(0, time);
      envelope.gain.linearRampToValueAtTime(0.15, time + 0.022);
      envelope.gain.linearRampToValueAtTime(0.045, time + duration * 0.55);
      envelope.gain.linearRampToValueAtTime(0, time + duration);
      oscillator.connect(envelope).connect(voice);
      oscillator.onended = () => {
        oscillator.disconnect();
        envelope.disconnect();
        remaining -= 1;
        if (!remaining) voice.disconnect();
      };
      oscillator.start(time);
      oscillator.stop(time + duration);
    }

    active = { type, gain: voice, end: start + Math.max(...notes.map(([, offset, duration]) => offset + duration)) };
    lastPlayed.set(type, performance.now());
  } catch { /* Playback failure must not interrupt the workspace. */ }
}
