import { existsSync } from 'node:fs';
import { run } from '../shared/exec.ts';
import { plainLine } from '../shared/hidden-text.ts';
import type { GateRequest } from '../shared/types.ts';

function notifierBin(): string | null {
  if (process.env.GH_GATE_NOTIFIER) return process.env.GH_GATE_NOTIFIER;
  for (const p of ['/opt/homebrew/bin/terminal-notifier', '/usr/local/bin/terminal-notifier']) if (existsSync(p)) return p;
  return null;
}

/** Banner for a new request; clicking it opens the review page (url carries the login token). */
export async function notifyNewRequest(r: GateRequest, url: string): Promise<void> {
  const bin = notifierBin();
  if (!bin || process.env.GH_GATE_NOTIFIER === 'off') return;
  const plain = plainLine(r.draft.title, 121), title = [...plain].length > 120 ? `${[...plain].slice(0, 117).join('')}...` : plain;
  const res = await run(bin, [
    '-title', 'gh-gate: approval needed',
    '-subtitle', r.type === 'secret.set' ? 'Protected secret: individual approval' : `${r.operation?.spec.title ?? (r.draft.draft ? 'Draft pull request' : 'Pull request')} in ${r.repo}`,
    // terminal-notifier treats a leading '-' or '[' specially; prefix keeps agent text inert.
    '-message', `Request: ${title}`,
    '-open', url,
    '-group', `gh-gate-${r.id}`,
    '-sound', 'default',
  ]);
  if (res.code !== 0) console.error(`notification failed: ${res.stderr.trim()}`);
}
