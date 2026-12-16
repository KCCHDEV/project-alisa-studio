import { expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { projectCommands } from '../src/server/project-commands';
import { commandList, expandTemplate, matches, parseCommand, skillRequest } from '../src/web/commands';

const studio = commandList(true);
const agent = commandList(false);

test('commands and aliases resolve consistently in each composer', () => {
  for (const list of [studio, agent]) {
    for (const command of list) {
      for (const name of [command.id, ...command.aliases ?? []]) {
        expect(parseCommand('/' + name, list)?.command).toBe(command);
        expect(matches(list, name)[0]).toBe(command);
      }
    }
  }
  expect(parseCommand('/resume', agent)?.command).toBeUndefined();
  expect(parseCommand('/launch', studio)?.command).toBeUndefined();
});

test('arguments, Thai, alias and model routes are preserved', () => {
  expect(parseCommand('/MODELS router/Dev-X', studio)?.args).toBe('router/Dev-X');
  expect(parseCommand('/plan ลองระบบ\nทดสอบ', agent)?.args).toBe('ลองระบบ\nทดสอบ');
  expect(parseCommand('try /help', studio)).toBeNull();
  expect(parseCommand('/usr/bin/env', studio)).toBeNull();
  expect(parseCommand('/nonesuch x', agent)?.command).toBeUndefined();
  expect(parseCommand('/review', studio)?.command?.mode).toBe('ask');
});

test('template arguments preserve quotes, dollar signs and literal shell snippets', () => {
  expect(expandTemplate('Check $0 and $ARGUMENTS[1] for $ARGUMENTS', '"a b" $2')).toBe('Check a b and $2 for "a b" $2');
  expect(expandTemplate('!command', 'topic')).toBe('!command\n\ntopic');
});

test('project discovery respects priorities, namespaces and protected commands', () => {
  const root = fs.mkdtempSync(path.join(process.cwd(), '.alisa-command-test-'));
  const put = (name: string, body: string) => {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), body);
  };
  try {
    put('.claude/commands/team/lint.md', '---\r\ndescription: Lint app\r\nargument-hint: file\r\n---\r\nCheck $0');
    put('.claude/commands/help.md', 'low');
    put('.alisa/commands/help.md', 'high');
    put('.claude/skills/work/SKILL.md', 'work');
    put('.alisa/skills/private/SKILL.md', '---\nuser-invocable: false\n---\nprivate');
    put('.alisa/commands/large.md', 'x'.repeat(33000));
    const extras = projectCommands(root);
    expect(extras).toHaveLength(3);
    const list = commandList(true, extras);
    expect(parseCommand('/help', list)?.command?.template).toBeUndefined();
    expect(parseCommand('/project:help', list)?.command?.template).toBe('high');
    expect(parseCommand('/team:lint', list)?.command).toMatchObject({ detail:'Lint app', args:'file', template:'Check $0' });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('skills chain without running local actions and require preview for templates', () => {
  const first = { id:'a', group:'Skill', skill:'A', prompt:'use A', detail:'A' };
  const list = commandList(false, [first, { id:'b', group:'Project', template:'inspect $0', detail:'B' }]);
  expect(skillRequest(first, '/b test', list)).toEqual({ skills:['A'], preview:true, prompt:'use A\n\ninspect test' });
  expect(skillRequest(first, '/yolo', list).prompt).toContain('/yolo');
  expect(() => skillRequest(first, '/a '.repeat(6), list)).toThrow();
});
