import { isAbsolute } from 'node:path';

// Operator-owned configuration only. Never accept extension paths from job input.
export function backgroundProfile(raw = process.env.NOOKFRAME_JOBS_PROFILE) {
  const base = ['read', 'grep', 'find', 'ls'];
  const config = raw === undefined ? {} : JSON.parse(raw);
  if (!config || typeof config !== 'object' || Array.isArray(config) || Object.keys(config).some(k => !['extensions', 'skills', 'tools'].includes(k))) throw new Error('Invalid background profile');
  function list(key: string, valid: (s: string) => boolean): string[] {
    const items = config[key] === undefined ? [] : config[key];
    if (!Array.isArray(items) || !items.every(s => typeof s === 'string' && valid(s))) throw new Error(`Invalid background profile ${key}`);
    return items;
  }
  const extensions = list('extensions', isAbsolute), skills = list('skills', isAbsolute);
  const tools = [...base, ...list('tools', s => /^job_[a-z0-9_]+$/.test(s))];
  const args = ['--no-approve', '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files', ...extensions.flatMap(p => ['--extension', p]), ...skills.flatMap(p => ['--skill', p]), '--tools', tools.join(',')];
  return { args, tools, toolProfile: raw ? 'operator-configured' : 'filesystem-read-only' };
}
