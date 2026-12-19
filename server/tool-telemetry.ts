import type { ToolOperation } from '../shared/protocol.js';
import { logger } from './logging.js';

export type RunSource = 'interactive' | 'scheduled' | 'manual' | 'external';
const tools = new Set(['bash', 'read', 'write', 'edit', 'grep', 'find', 'ls']);
const dependencies = new Set(['jq', 'rg', 'fd', 'curl', 'wget', 'git', 'gh', 'python', 'python3', 'pip', 'node', 'npm', 'requests', 'bs4', 'yaml', 'pandas', 'numpy', 'PIL', 'mailctl', 'calendarctl']);

// Output is untrusted. Match signatures locally; never include arbitrary captures in logs.
function failure(output: string) {
  const text = output.slice(-8192);
  const missing = /(?:^|\s)([\w.-]+): (?:command )?not found\s*$/m.exec(text)
    ?? /ModuleNotFoundError: No module named ['"]([\w.-]+)['"]/.exec(text);
  if (missing) return { category: 'missing_dependency', dependency: dependencies.has(missing[1]) ? missing[1] : 'other' };
  if (/permission denied|operation not permitted|EACCES/i.test(text)) return { category: 'permission' };
  if (/timed? out|timeout|ETIMEDOUT/i.test(text)) return { category: 'timeout' };
  if (/KeyError:|SyntaxError:|TypeError:|invalid arguments|syntax error/i.test(text)) return { category: 'invalid_input' };
  if (/no such file or directory|ENOENT/i.test(text)) return { category: 'environment' };
  if (/rate limit|ECONNREFUSED|ENOTFOUND|HTTP\S* (?:401|403|429|5\d\d)\b/i.test(text)) return { category: 'external_service' };
  return { category: 'unknown' };
}

// Only live, started operations reach here. History and toolResult echoes are not executions.
export function logTool(tool: ToolOperation, model: string, source: RunSource) {
  if (process.env.NOOKFRAME_TOOL_TELEMETRY !== '1' || tool.startedAt === undefined || tool.endedAt === undefined) return;
  try {
    const id = model.split('/').at(-1) ?? '';
    logger.info({
      event: 'tool_execution',
      tool: tools.has(tool.name) ? tool.name : tool.name.startsWith('mcp__') ? 'mcp' : 'other',
      outcome: tool.status,
      model: /^(?:gpt-\d(?:\.\d{1,2})?(?:-astra|-mini|-codex)?|claude-(?:opus|sonnet|haiku)-\d(?:-\d)?|gemini-\d(?:\.\d)?-(?:pro|flash))$/.test(id) ? id : 'other',
      source,
      durationMs: Math.max(0, tool.endedAt - tool.startedAt),
      ...(tool.status === 'failed' ? failure(tool.output) : {}),
    });
  } catch { /* Diagnostics must not interrupt the agent. */ }
}
