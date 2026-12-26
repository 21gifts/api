/**
 * The last column of docs/test-results.csv and docs/response-times.csv.
 *
 * `ignored_until` is empty or a time at most 30 days ahead. Until then its row
 * holds nothing back; the result of the row stays as it is and every report
 * names the row. Only the scripts of the two lists set and remove it.
 */

export const IGNORED = 'ignored_until';
export const MAX_IGNORE_DAYS = 30;

/** Every row of a release is at most this old. */
export const MAX_AGE_HOURS = 72;

const TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/;

/**
 * Whether a time with a trailing `Z` exists: `Date` moves a 30 February.
 * @param {string} time
 * @returns {boolean}
 */
export function isTime(time) {
  const date = new Date(time);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(time.slice(0, 19));
}

/**
 * Why a row cannot be ignored until `until`; a time that has passed is no error.
 * @param {string} until
 * @param {number} now
 * @returns {string | undefined}
 */
function ignoreProblem(until, now) {
  if (!TIME.test(until) || !isTime(until)) return 'is no time like 2027-01-10T00:00:00Z';
  return Date.parse(until) > now + MAX_IGNORE_DAYS * 86_400_000
    ? `is more than ${MAX_IGNORE_DAYS} days ahead`
    : undefined;
}

/**
 * Splits rows into those ignored now and those whose time is wrong.
 * @param {Array<{ name: string, until: string }>} rows
 * @param {number} now
 * @returns {{ ignored: Map<string, string>, wrong: Array<{ name: string, problem: string }> }}
 */
export function ignoresOf(rows, now) {
  const ignored = new Map();
  const wrong = [];
  for (const { name, until } of rows.filter((row) => row.until)) {
    const problem = ignoreProblem(until, now);
    if (problem) wrong.push({ name, problem: `${IGNORED} ${problem}: ${until}` });
    else if (Date.parse(until) > now) ignored.set(name, until);
  }
  return { ignored, wrong };
}

/**
 * What the first line of a report says: a green check holds at most until the
 * first of these times.
 * @param {ReturnType<typeof ignoresOf>} ignores
 * @returns {string}
 */
export function ignoreText({ ignored, wrong }) {
  const [first] = [...ignored.values()].sort();
  return [
    `${ignored.size} ignored${first ? `, the first until ${first}` : ''}`,
    ...(wrong.length ? [`${wrong.length} with a wrong ${IGNORED}`] : []),
  ].join('; ');
}

/**
 * Reads `--ignore <time> <name ...>` and `--unignore <name ...>`.
 * @param {string[]} args
 * @param {number} now
 * @returns {{ names: string[], until: string } | undefined} `undefined` for other arguments.
 */
export function ignoreOf([option, ...rest], now) {
  if (option !== '--ignore' && option !== '--unignore') return undefined;
  const until = option === '--ignore' ? (rest.shift() ?? '') : '';
  if (option === '--ignore') {
    const problem =
      ignoreProblem(until, now) ?? (Date.parse(until) > now ? undefined : 'is not in the future');
    if (problem) throw new Error(`${IGNORED} ${problem}: ${until}`);
  }
  if (!rest.length) throw new Error("usage: --ignore <time> '<name>' ..., --unignore '<name>' ...");
  return { names: rest, until };
}

/**
 * Takes the options of a check from its arguments.
 * @param {string[]} args
 * @param {string} root The default of `--root`.
 * @returns {{ root: string, base: string | null, isDue: boolean }}
 */
export function checkOptions(args, root) {
  const rest = [...args];
  const take = (option, otherwise) => {
    const at = rest.indexOf(option);
    return at < 0 ? otherwise : rest.splice(at, 2)[1];
  };
  const options = { root: take('--root', root), base: take('--base', null) };
  const isDue = rest[0] === '--due';
  if (!options.root || options.base === undefined || options.base === '' || rest.length > +isDue) {
    throw new Error('usage: check.mjs [--root <directory>] [--base <commit>] [--due]');
  }
  return { ...options, isDue };
}

/**
 * One section of a report.
 * @param {string} title
 * @param {string[]} entries
 * @returns {string[]}
 */
export const section = (title, entries) => [
  '',
  `## ${title}`,
  '',
  ...(entries.length ? entries.map((entry) => `- ${entry}`) : ['- none']),
];
