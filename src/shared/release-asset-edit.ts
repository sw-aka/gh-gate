import type { OperationFields, OperationSpec } from './operations.ts';

export const RELEASE_ASSET_EDIT_OPERATIONS: Record<string, OperationSpec> = {
  'release.edit-asset': {
    title: 'Edit release asset metadata', group: 'Releases', target: 'name',
    fields: [
      { key: 'name', label: 'Existing asset name', kind: 'text', required: true },
      { key: 'new-name', label: 'Replacement asset name', kind: 'text' },
      { key: 'label', label: 'Replacement display label', kind: 'text', hint: 'Nonempty replacement text; clearing is not supported yet.' },
    ],
  },
};
export const isReleaseAssetEdit = (type: string): boolean => Object.hasOwn(RELEASE_ASSET_EDIT_OPERATIONS, type);
export const RELEASE_ASSET_EDIT_LIMITS = Object.freeze({ nameBytes: 200, labelBytes: 1024 });

export function validateReleaseAssetName(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !value.trim() || value !== value.trim() || value === '.' || value === '..' || value.startsWith('-') ||
      /[\x00-\x1f\x7f/\\#]/.test(value) || new TextEncoder().encode(value).length > RELEASE_ASSET_EDIT_LIMITS.nameBytes) {
    throw new Error('asset name must be a safe filename of at most 200 UTF-8 bytes');
  }
}

/** Standalone validator: no coercion, raw routes, upload data or implicit clearing. */
export function validateReleaseAssetEdit(type: string, fields: OperationFields): void {
  if (!isReleaseAssetEdit(type)) return;
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) throw new Error('release asset metadata fields must be an object');
  for (const key of Object.keys(fields)) if (!['name', 'new-name', 'label'].includes(key)) throw new Error('unsupported release asset metadata field');
  validateReleaseAssetName(fields.name);
  if (!Object.hasOwn(fields, 'new-name') && !Object.hasOwn(fields, 'label')) throw new Error('provide a replacement asset name or label');
  if (Object.hasOwn(fields, 'new-name')) validateReleaseAssetName(fields['new-name']);
  if (Object.hasOwn(fields, 'label') && (typeof fields.label !== 'string' || !fields.label.trim() || /[\x00-\x1f\x7f]/.test(fields.label) ||
      new TextEncoder().encode(fields.label).length > RELEASE_ASSET_EDIT_LIMITS.labelBytes)) throw new Error('asset label must be nonempty text of at most 1024 UTF-8 bytes; clearing is not supported');
}
