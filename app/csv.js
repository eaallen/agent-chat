/** Reads CSV text into rows of cells, at most `maxRows`. A cell in quotes can hold commas, line breaks and "" for a quote. */
export function readCsv(text, maxRows = Infinity) {
  const rows = [];
  let row = [];
  const cell = /(?:"((?:[^"]|"")*)"([^,\r\n]*)|([^,\r\n]*))(,|\r\n|\r|\n|$)/y;
  while (cell.lastIndex < text.length && rows.length < maxRows) {
    const [, quoted, after, plain, end] = cell.exec(text) || [];
    if (end === undefined) break;
    row.push(quoted === undefined ? plain : quoted.replaceAll('""', '"') + after);
    if (end === ',') {
      if (cell.lastIndex === text.length) row.push(''); // The text ends in a comma.
      else continue;
    }
    if (row.length > 1 || row[0]) rows.push(row);
    row = [];
  }
  if (row.length) rows.push(row);
  return rows;
}
