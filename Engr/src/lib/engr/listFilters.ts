export type Column = string;
export type Filters = Map<Column, Set<string>>;
export type TableRow = { values: Record<Column, string>; searchText: string };

const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

export function matches(row: TableRow, query: string, filters: Filters, except?: Column) {
  if (query && !row.searchText.includes(query)) return false;
  for (const [key, selected] of filters) {
    if (key !== except && !selected.has(row.values[key])) return false;
  }
  return true;
}

// Offer choices from rows that match the other columns, keeping existing selections removable.
export function choices(rows: TableRow[], query: string, filters: Filters, key: Column) {
  const options = new Map<string, number>();
  for (const value of filters.get(key) ?? []) options.set(value, 0);
  for (const row of rows) {
    if (!matches(row, query, filters, key)) continue;
    const value = row.values[key];
    options.set(value, (options.get(value) ?? 0) + 1);
  }
  return [...options].sort(([a], [b]) => collator.compare(a, b));
}

export function groupRows<T extends TableRow>(rows: T[], key: Column) {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const label = row.values[key];
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label)!.push(row);
  }
  return [...groups].sort(([a], [b]) => collator.compare(a, b));
}
