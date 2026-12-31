/**
 * docs/test-results.csv: the last result of every heavy test run, one row per
 * run in the order of runs.json. `0,0,0,` is a run without a result yet.
 */
import { IGNORED, isTime } from '../lists/ignored-until.mjs';

export const FILE = 'docs/test-results.csv';
export const HEADER = `test,last_run,duration_seconds,cpu_cores,result,${IGNORED}`;
export const NEVER = '0,0,0,';
const RESULT = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ),\d+(\.\d+)?,[1-9]\d*,(pass|fail)$/;

/**
 * Whether the values are a result of a time that exists.
 * @param {string} values
 * @returns {boolean}
 */
export function isResult(values) {
  const time = RESULT.exec(values)?.[1];
  return Boolean(time) && isTime(time);
}

/**
 * The parts of a line: its name, the row up to the result, the last column.
 * @param {string} line
 * @returns {{ name: string, row: string, until: string }}
 */
export function partsOf(line) {
  const cells = line.split(',');
  return { name: cells[0], row: cells.slice(0, 5).join(','), until: cells.slice(5).join(',') };
}

/**
 * The rows of the list; throws unless it has exactly one readable row per run.
 * @param {string} text
 * @param {string[]} names
 * @returns {Array<ReturnType<typeof partsOf>>}
 */
export function parseList(text, names) {
  const [header, ...lines] = text.split('\n');
  if (header !== HEADER || lines.pop() !== '') {
    throw new Error(`the first line is not ${HEADER}, or the last line is cut`);
  }
  const rows = lines.map(partsOf);
  const problems = rows
    .filter(({ name, row }) => {
      const values = row.slice(name.length + 1);
      return values !== NEVER && !isResult(values);
    })
    .map(({ row }) => `unreadable row: ${row}`);
  const found = rows.map(({ name }) => name);
  for (const name of names) if (!found.includes(name)) problems.push(`no row for ${name}`);
  for (const name of found) if (!names.includes(name)) problems.push(`no run for the row ${name}`);
  if (!problems.length && found.join('\n') !== names.join('\n')) {
    problems.push('the rows are not in the order of the runs, or one is there twice');
  }
  if (problems.length) throw new Error(problems.join('\n'));
  return rows;
}

/**
 * @param {Array<{ row: string, until: string }>} rows
 * @returns {string}
 */
export const formatList = (rows) =>
  `${[HEADER, ...rows.map(({ row, until }) => `${row},${until}`)].join('\n')}\n`;
