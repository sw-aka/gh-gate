import type { OperationFields, OperationSpec } from './operations.ts';
import { validateVariable } from './variables.ts';
export const SECRET_DELETE_OPERATIONS: Record<string, OperationSpec> = {
  'secret.delete': { title: 'Delete repository secret', group: 'Code', target: 'none', destructive: true, fields: [
    { key: 'name', label: 'Secret name', kind: 'text', required: true, refreshOnChange: true },
    { key: 'app', label: 'Secret consumer', kind: 'choice', choices: ['actions', 'codespaces', 'dependabot'], refreshOnChange: true, hint: 'Defaults to Actions. The selected app identifies a separate secret with this name.' },
    { key: 'env', label: 'Environment (Actions only; omit for repository scope)', kind: 'text', refreshOnChange: true },
  ] },
};
export function validateSecretDelete(type: string, fields: OperationFields): void {
  if (type !== 'secret.delete') return;
  validateVariable('variable.delete', fields);
  if (fields.app !== undefined && !['actions', 'codespaces', 'dependabot'].includes(String(fields.app))) throw new Error('unsupported secret app');
  if (fields.env !== undefined && fields.app !== undefined && fields.app !== 'actions') throw new Error('environment secrets are available only for Actions');
}
