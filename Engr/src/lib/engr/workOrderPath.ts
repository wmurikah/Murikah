/** Resolve the detail screen only. Each destination separately enforces access. */
export function workOrderPath(id: string, scope?: string | null): string {
  const prefix = scope === 'technician' || scope === 'contractor' ? '/' + scope : '';
  return `${prefix}/workorders/${encodeURIComponent(id)}`;
}
