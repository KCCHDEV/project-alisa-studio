/**
 * Sorting a gateway's model list (OmniRoute serves hundreds) into groups by
 * what they are good for, and searching it. Pure, for the model menu and the
 * settings screen.
 */

export type ModelGroupId = 'coding' | 'reasoning' | 'fast' | 'free' | 'other';

export interface ModelGroup {
  id: ModelGroupId;
  label: string;
  models: string[];
}

export const MODEL_GROUP_LABELS: Record<ModelGroupId, string> = {
  coding: 'Coding',
  reasoning: 'Reasoning',
  fast: 'Fast',
  free: 'Free',
  other: 'Other models',
};

const ORDER: ModelGroupId[] = ['coding', 'reasoning', 'fast', 'free', 'other'];

/** The part after the provider prefix (`openai/gpt-5` → `gpt-5`), lower case. */
function bare(id: string) {
  const lower = id.toLowerCase();
  return lower.includes('/') ? lower.slice(lower.lastIndexOf('/') + 1) : lower;
}

/** Which group a model id belongs to; the first rule that matches wins. */
export function modelGroup(id: string): ModelGroupId {
  const lower = id.toLowerCase();
  const name = bare(id);
  // Free tiers first: OpenRouter-style `:free`, or a `free` route/combo.
  if (/(^|[:/_-])free($|[:/_-])/.test(lower)) return 'free';
  if (/cod(e|er|ing|ex)|devstral|starcoder|swe|qwen.*coder|kimi-k2|deepseek-v3|claude.*(sonnet|opus)|gpt-5(\.\d+)?-codex/.test(lower)) return 'coding';
  if (/(^|[-_./])(o1|o3|o4)([-_.]|$)|reason|think|r1\b|deepseek-r|qwq|-pro\b|opus|gpt-5(\.\d+)?$|gemini-.*pro/.test(lower)) return 'reasoning';
  if (/fast|flash|mini|nano|lite|haiku|turbo|small|instant|8b|7b|3b|1b/.test(name)) return 'fast';
  return 'other';
}

/** Case-insensitive match on every word of the query, in any order. */
export function modelMatches(id: string, query: string) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const lower = id.toLowerCase();
  return words.every(word => lower.includes(word));
}

/**
 * Group (and filter) a list. OmniRoute's own `auto/…` combos keep their order
 * at the top of each group, then the rest alphabetically.
 */
export function groupModels(models: string[], query = ''): ModelGroup[] {
  const seen = new Set<string>();
  const groups = new Map<ModelGroupId, string[]>(ORDER.map(id => [id, []]));
  for (const raw of models) {
    const id = raw.trim();
    if (!id || seen.has(id) || (query && !modelMatches(id, query))) continue;
    seen.add(id);
    groups.get(modelGroup(id))!.push(id);
  }
  return ORDER.map(id => ({
    id,
    label: MODEL_GROUP_LABELS[id],
    models: groups.get(id)!.sort((a, b) => {
      const autoA = a.startsWith('auto/') ? 0 : 1;
      const autoB = b.startsWith('auto/') ? 0 : 1;
      return autoA - autoB || a.localeCompare(b);
    }),
  })).filter(group => group.models.length > 0);
}
