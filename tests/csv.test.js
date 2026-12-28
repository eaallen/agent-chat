// How the file viewer reads CSV files.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readCsv } from '../app/csv.js';

test('cells, quotes, empty cells and every kind of line end', () => {
  assert.deepEqual(readCsv('a,b\r\n1,2\n3,\r"x, ""y""\nz",4\n'), [['a', 'b'], ['1', '2'], ['3', ''], ['x, "y"\nz', '4']]);
  assert.deepEqual(readCsv('a,'), [['a', '']]);
  assert.deepEqual(readCsv(',\n\nb'), [['', ''], ['b']]);
  assert.deepEqual(readCsv(''), []);
});

test('text that is not good CSV still ends, and keeps what it can', () => {
  assert.deepEqual(readCsv('"open,b\nc'), [['"open', 'b'], ['c']]);
  assert.deepEqual(readCsv('"a"b,c'), [['ab', 'c']]);
  assert.equal(readCsv('1\n'.repeat(5000), 10).length, 10);
  const started = performance.now();
  readCsv('"a,'.repeat(150000));
  readCsv('""'.repeat(250000));
  assert.ok(performance.now() - started < 2000);
});
