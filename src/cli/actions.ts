import { ACTION_OPERATIONS, isActions } from '../shared/actions.ts';
import type { OperationFields } from '../shared/operations.ts';
import type { FlagSpec } from './completion.ts';
import { readBoundedUtf8Input } from './input-file.ts';

export function actionFlagSpecs(type: string): FlagSpec[] | null {
  if (!isActions(type)) return null;
  const aliases: Record<string, string> = { job: 'j', debug: 'd', ref: 'r', all: 'a' };
  return [
    // -j is collected as an array so a repeated job is reported instead of silently keeping the last one.
    ...ACTION_OPERATIONS[type].fields.filter(f => !['run-id', 'workflow', 'cache'].includes(f.key)).map(f => ({ long: f.key, short: aliases[f.key], kind: f.kind === 'boolean' ? 'bool' as const : f.key === 'job' ? 'array' as const : 'string' as const })),
    ...(type === 'run.rerun' ? [{ long: 'runs', kind: 'list' as const }] : []),
    ...(type === 'workflow.run' ? [{ long: 'field', short: 'F', kind: 'array' as const }, { long: 'raw-field', short: 'f', kind: 'array' as const }] : []),
    { long: 'repo', short: 'R', kind: 'string' }, { long: 'help', short: 'h', kind: 'bool' },
    ...['no-wait', 'dry-run', 'json'].map(long => ({ long, kind: 'bool' as const })),
  ];
}
export function actionHelp(type: string) {
  const selector = type === 'run.rerun' ? '<run-id>... | --runs <id,id,...>' : type.startsWith('run.') ? '<run-id>' : type.startsWith('workflow.') ? '<workflow-id|filename|name>' : '[<cache-id|key> | --all]';
  return `gh-gate ${type.replace('.', ' ')} ${selector} [flags]\n${ACTION_OPERATIONS[type].title}. Creates a reviewed request; never writes directly.\n\n${actionFlagSpecs(type)!.map(f => `  ${f.short ? `-${f.short}, ` : ''}--${f.long}${f.kind === 'bool' ? '' : ' value'}`).join('\n')}\n\n${type === 'workflow.run' ? '--json reads inputs from stdin; -F key=@file reads a local file. --inputs accepts a JSON object. Choose one input form. Inputs and ref are editable before approval.\n' : ''}${type === 'run.rerun' ? 'With no --failed or --job, every job of the run is rerun. --failed reruns failed, cancelled and timed out jobs. Several run IDs (up to 20) make one reviewed request; --job takes one job of one run, because GitHub reruns a single job at a time (use --failed for several).\n' : ''}An explicit selector is required (cache --all is the exception). No terminal selector prompts. The review page permits selecting another resource and reloads evidence on Save.\n`;
}
export async function actionFields(type: string, positional: string[], flags: Record<string, string | string[] | boolean>): Promise<OperationFields> {
  if (type === 'run.rerun') {
    const jobs = flags.job as string[] | undefined;
    if (jobs && jobs.length > 1) throw new Error('GitHub reruns one job per request: give a single --job, or use --failed to rerun every failed job');
    const ids = [...positional.flatMap(v => v.split(/[\s,]+/)), ...(flags.runs as string[] ?? [])].filter(Boolean);
    if (!ids.length) throw new Error('provide at least one workflow run ID');
    const fields: OperationFields = { 'run-id': ids.join(',') };
    for (const f of ACTION_OPERATIONS[type].fields) if (f.key !== 'run-id' && flags[f.key] !== undefined) fields[f.key] = f.key === 'job' ? jobs![0] : flags[f.key];
    return fields;
  }
  if (positional.length !== (type === 'cache.delete' && flags.all ? 0 : 1)) throw new Error(type === 'workflow.run' && !positional.length ? 'Name the workflow: gh-gate workflow run WORKFLOW' : 'provide one explicit Actions selector, or cache delete --all');
  const key = type.startsWith('run.') ? 'run-id' : type.startsWith('workflow.') ? 'workflow' : 'cache';
  const fields: OperationFields = positional.length ? { [key]: positional[0] } : {};
  for (const f of ACTION_OPERATIONS[type].fields) if (flags[f.key] !== undefined) fields[f.key] = flags[f.key];
  if (type === 'workflow.run') {
    const pairs = [...(flags.field as string[] ?? []), ...(flags['raw-field'] as string[] ?? [])];
    if ([flags.json === true, flags.inputs !== undefined, pairs.length > 0].filter(Boolean).length > 1) throw new Error('choose --json, --inputs, or field flags');
    if (flags.json) fields.inputs = await readBoundedUtf8Input('-', 65536);
    if (pairs.length) {
      const inputs: Record<string, string> = Object.create(null);
      for (const [flag, fileSyntax] of [['field', true], ['raw-field', false]] as const) {
        for (const pair of (flags[flag] as string[] ?? [])) {
          const split = pair.indexOf('='); if (split < 1) throw new Error('workflow fields require key=value');
          const name = pair.slice(0, split); let value = pair.slice(split + 1);
          if (Object.hasOwn(inputs, name)) throw new Error(`duplicate workflow input: ${name}`);
          if (fileSyntax && value.startsWith('@')) value = await readBoundedUtf8Input(value.slice(1), 65536);
          inputs[name] = value;
        }
      }
      fields.inputs = JSON.stringify(inputs);
    }
  }
  return fields;
}
