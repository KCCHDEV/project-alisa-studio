import { discoverSkills } from '../core/skills';
import { z } from 'zod';
import type { ToolDefinition } from '../core/types.ts';

export const ManageSkillInputSchema = z.object({
  action: z.enum(['list', 'read', 'load']).describe('Skill action'),
  name: z.string().optional().describe('Skill name to read or load'),
});

export const manageSkillTool: ToolDefinition<z.infer<typeof ManageSkillInputSchema>, any> = {
  name: 'manage_skill',
  description: 'Discover, inspect, and load domain skills dynamically from AppData/Local/hermes/skills.',
  parameters: ManageSkillInputSchema,
  execute: async (args, context) => {
    const skills = discoverSkills(context.cwd, context.pluginSkills);
    if (args.action === 'list') return { skills: skills.map(({ content, ...entry }) => entry) };
    // Plugin skills are `plugin:skill`; a bare `skill` matches when only one plugin has it.
    const wanted = (args.name || '').trim().replace(/^\//, '');
    const exact = skills.find(s => s.name === wanted);
    const bySuffix = exact ? [] : skills.filter(s => s.name.endsWith(`:${wanted}`));
    const skill = exact ?? (bySuffix.length === 1 ? bySuffix[0] : undefined);
    if (!skill) throw new Error(bySuffix.length > 1 ? `Several skills are named ${wanted}: ${bySuffix.map(s => s.name).join(', ')}` : 'Skill not found in the active catalog');
    return skill;
  },
};
