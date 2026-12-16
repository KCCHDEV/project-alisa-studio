import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * Files git does not carry (`.env`, local config) copied from the project into
 * each new worktree, so an agent there can build and run the project.
 *
 * The list comes from the project's settings in the Rust core (Settings →
 * Worktrees), published in the hand-off as `copyFiles`. `validCopyPattern`
 * applies the same rules as `valid_copy_pattern` in
 * `alisa-core/src/worktree_setup.rs`; the two must change together.
 */

const MAX_FILES = 200;
const MAX_FILE_BYTES = 10 * 1024 * 1024;

export interface CopyReport {
  /** Paths (relative to the project) copied into the worktree. */
  copied: string[];
  /** Already present in the worktree (tracked by git, or copied before); left as they are. */
  kept: string[];
  skipped: { path: string; reason: string }[];
}

export function validCopyPattern(pattern: string): boolean {
  const value = pattern.trim();
  if (!value || value.length > 200 || /[\u0000-\u001f\u007f\\:[\]{}"<>|]/.test(value)) return false;
  if (value.startsWith('/') || value.startsWith('~')) return false;
  const parts = value.split('/');
  return parts.every((part, index) =>
    part !== ''
    && part !== '.'
    && part !== '..'
    && part.toLowerCase() !== '.git'
    && !part.includes('**')
    && (index === parts.length - 1 || !/[*?]/.test(part)));
}

function wildcard(pattern: string): RegExp {
  const source = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]');
  return new RegExp(`^${source}$`);
}

function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

/** A real directory reached without following a link, or null. */
function plainDirectory(root: string, parts: string[]): string | null {
  let current = root;
  for (const part of parts) {
    current = path.join(current, part);
    try {
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink() || !stat.isDirectory()) return null;
    } catch {
      return null;
    }
  }
  return current;
}

/**
 * Copy the files matching `patterns` from `projectDir` into the same place in
 * `worktreeDir`. Never overwrites, never follows links, and never writes
 * outside the worktree.
 */
export function copyIntoWorktree(projectDir: string, worktreeDir: string, patterns: string[]): CopyReport {
  const report: CopyReport = { copied: [], kept: [], skipped: [] };
  const worktreeReal = fs.realpathSync(worktreeDir);
  const seen = new Set<string>();
  for (const raw of patterns) {
    const pattern = typeof raw === 'string' ? raw.trim() : '';
    if (!validCopyPattern(pattern)) {
      report.skipped.push({ path: String(raw), reason: 'not a path inside the project' });
      continue;
    }
    const parts = pattern.split('/');
    const name = parts.pop()!;
    const sourceDir = plainDirectory(projectDir, parts);
    if (!sourceDir) continue;
    const matcher = /[*?]/.test(name) ? wildcard(name) : null;
    let names: string[];
    try {
      names = matcher ? fs.readdirSync(sourceDir).filter(entry => matcher.test(entry) && entry.toLowerCase() !== '.git') : [name];
    } catch {
      continue;
    }
    for (const entry of names.sort()) {
      const relative = [...parts, entry].join('/');
      if (seen.has(relative)) continue;
      seen.add(relative);
      if (report.copied.length >= MAX_FILES) {
        report.skipped.push({ path: relative, reason: `more than ${MAX_FILES} files` });
        continue;
      }
      const source = path.join(sourceDir, entry);
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(source);
      } catch {
        continue; // A plain path that does not exist in the project.
      }
      if (stat.isSymbolicLink() || !stat.isFile()) {
        report.skipped.push({ path: relative, reason: stat.isSymbolicLink() ? 'a link' : 'not a file' });
        continue;
      }
      if (stat.size > MAX_FILE_BYTES) {
        report.skipped.push({ path: relative, reason: 'larger than 10 MB' });
        continue;
      }
      const target = path.join(worktreeDir, ...parts, entry);
      try {
        fs.lstatSync(target);
        report.kept.push(relative);
        continue;
      } catch {
        // Not there yet: copy it.
      }
      try {
        const targetDir = path.dirname(target);
        fs.mkdirSync(targetDir, { recursive: true });
        // A folder in the checkout could be a link that points elsewhere.
        if (!isInside(worktreeReal, fs.realpathSync(targetDir))) {
          report.skipped.push({ path: relative, reason: 'its folder leads outside the worktree' });
          continue;
        }
        fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
        report.copied.push(relative);
      } catch (error) {
        report.skipped.push({ path: relative, reason: error instanceof Error ? error.message : 'copy failed' });
      }
    }
  }
  return report;
}
