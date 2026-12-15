import assert from 'node:assert/strict';
import test from 'node:test';
import { choices, groupRows, matches, type Filters } from '../src/lib/engr/listFilters.ts';

function row(Location: string, Category: string, Status: string) {
  return {
    values: { Location, Category, Status },
    searchText: [Location, Category, Status].join(' ').toLowerCase(),
  };
}

const rows = [
  row('Site 10', 'Tank', 'Active'),
  row('Site 2', 'Tank', 'Inactive'),
  row('Site 2', 'Pump', 'Active'),
  row('Site 3', 'Not set', 'Active'),
];

test('multiple choices within a column combine with other columns and search', () => {
  const filters: Filters = new Map([
    ['Location', new Set(['Site 10', 'Site 2'])],
    ['Status', new Set(['Active'])],
  ]);
  assert.deepEqual(
    rows.filter((r) => matches(r, '', filters)),
    [rows[0], rows[2]],
  );
  assert.deepEqual(
    rows.filter((r) => matches(r, 'tank', filters)),
    [rows[0]],
  );
  assert.deepEqual(
    rows.filter((r) => matches(r, 'other', filters)),
    [],
  );
  filters.clear();
  assert.deepEqual(
    rows.filter((r) => matches(r, '', filters)),
    rows,
  );
});

test('column choices respect the other filters and only count loaded records', () => {
  const filters: Filters = new Map([['Category', new Set(['Tank'])]]);
  assert.deepEqual(choices(rows, '', filters, 'Category'), [
    ['Not set', 1],
    ['Pump', 1],
    ['Tank', 2],
  ]);
  assert.deepEqual(choices(rows, '', filters, 'Location'), [
    ['Site 2', 1],
    ['Site 10', 1],
  ]);
  assert.deepEqual(choices(rows, 'pump', filters, 'Category'), [
    ['Pump', 1],
    ['Tank', 0],
  ]);
  assert.deepEqual(choices(rows.slice(0, 1), '', new Map(), 'Location'), [['Site 10', 1]]);
});

test('groups sort naturally and preserve the original order and identity within each group', () => {
  const groups = groupRows(rows, 'Location');
  assert.deepEqual(
    groups.map(([label]) => label),
    ['Site 2', 'Site 3', 'Site 10'],
  );
  assert.deepEqual(groups[0][1], [rows[1], rows[2]]);
  assert.equal(groups[0][1][0], rows[1]);
  assert.deepEqual(groupRows([], 'Status'), []);
});
