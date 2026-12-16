import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveWorkspacePath } from '../core/workspace';

type Template = { id: string; detail: string; args: string; template: string; group: string };

/** Project templates are data. Never evaluate shell interpolation or change permissions. */
export function projectCommands(workspace: string) {
  const result = new Map<string, Template>();
  let budget = 512 * 1024;
  let directories = 128;
  function scan(dir: string, skills: boolean, prefix = '', depth = 0) {
    if (depth > 4 || --directories < 0) return;
    try {
      for (const entry of fs.readdirSync(resolveWorkspacePath(workspace, dir), { withFileTypes: true })) {
        if (budget <= 0 || result.size >= 150) return;
        if (entry.isSymbolicLink() || !/^[\w.-]+$/.test(entry.name) || entry.name.startsWith('.')) continue;
        const name = path.join(dir, entry.name);
        if (!skills && entry.isDirectory()) {
          scan(name, false, prefix + entry.name.toLowerCase() + ':', depth + 1);
          continue;
        }
        if (skills ? !entry.isDirectory() : !entry.isFile() || !/\.md$/i.test(entry.name)) continue;
        try {
          const file = resolveWorkspacePath(workspace, skills ? path.join(name, 'SKILL.md') : name);
          const stat = fs.statSync(file);
          if (!stat.isFile() || stat.size > Math.min(budget, 32768)) continue;
          budget -= stat.size;
          const body = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').replaceAll('\r\n', '\n');
          const header = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(body);
          const field = (key: string) => header?.[1].match(new RegExp('^' + key + ':[ \\t]*(.+)$', 'mi'))?.[1].trim().replace(/^["']|["']$/g, '');
          const template = body.slice(header?.[0].length ?? 0).trim();
          if (!template || field('user-invocable') === 'false') continue;
          const id = prefix + (skills ? entry.name : entry.name.replace(/\.md$/i, '')).toLowerCase();
          result.set(id, { id, group: skills ? 'Skill' : 'Project', template,
            detail: field('description') || name, args: field('argument-hint') || '[arguments]' });
        } catch { /* Skip unreadable entries. */ }
      }
    } catch { /* The folder is optional. */ }
  }
  for (const root of ['.claude', '.alisa']) {
    scan(root + '/commands', false);
    scan(root + '/skills', true);
  }
  return [...result.values()];
}
