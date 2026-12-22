// usage: node evaluate.cjs <file.jsonl>… . Prints Markdown. The rule and what counts as calm were fixed before the first number.
const { readFileSync } = require('node:fs');

const MOST_AT_REST = 40;
const MOST_AT_THE_PEAK = 80;
const FEWEST = 5;
const calm = (row) => row.load < row.cores && row.stolen < 2;

const rows = process.argv.slice(2).flatMap((file) =>
  readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line)),
);

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const half = sorted.length / 2;
  return sorted.length % 2 ? sorted[Math.floor(half)] : (sorted[half - 1] + sorted[half]) / 2;
};
const round = (n) => Math.round(n * 10) / 10;
const signed = (n) => `${n < 0 ? '' : '+'}${round(n)}`;
const both = ([service, agent]) => `service ${signed(service)} MB, agent ${signed(agent)} MB`;

const PROCESSES = ['service', 'agent'];
const FIELDS = [
  'own',
  'highest',
  'resident',
  'used',
  'newArea',
  'oldArea',
  'requestsMs',
  'runsMs',
  'medianRunMs',
];

function table(here, of, forms) {
  for (const process of PROCESSES) {
    console.log(`**${process}**, medians of the calm slots, MB and ms\n`);
    console.log(
      `| form | slots | calm | ${FIELDS.join(' | ')} | own, each slot | sent | lost to a full queue, each slot |`,
    );
    console.log(`|---|---|---|${FIELDS.map(() => '---').join('|')}|---|---|---|`);
    for (const form of forms) {
      const slots = here.filter((r) => r.process === process && r.form === form);
      const cells = FIELDS.map((field) => {
        const values = of(process, form, field);
        return values.length ? round(median(values)) : '';
      });
      const own = of(process, form, 'own');
      const each = (field) => slots.map((r) => r[field]).join(' ');
      console.log(
        `| ${form} | ${slots.length} | ${own.length} | ${cells.join(' | ')} | ${own.join(' ')} | ${median(slots.map((r) => r.sent))} | ${each('lost')} |`,
      );
    }
    console.log('');
  }
}

/** Whether tracing without the cap stays inside the limits; null with too few calm slots. */
function judge(memory) {
  const here = rows.filter((r) => r.memory === memory);
  const forms = [...new Set(here.map((r) => r.form))];
  const of = (process, form, field) =>
    here
      .filter((r) => calm(r) && r.process === process && r.form === form)
      .map((r) => r[field])
      .filter((v) => v !== undefined);
  console.log(
    `\n## ${memory ? `Each container limited to ${memory}, no vote` : 'No memory limit, as our compose file starts them'}\n`,
  );
  table(here, of, forms);

  const few = forms.filter((form) => PROCESSES.some((p) => of(p, form, 'own').length < FEWEST));
  if (few.length) {
    console.log(`Fewer than ${FEWEST} calm slots for ${few.join(', ')}: no result yet.`);
    return null;
  }
  const over = (field, form, base) =>
    PROCESSES.map((p) => median(of(p, form, field)) - median(of(p, base, field)));
  const rest = over('own', 'slim', 'off');
  const peak = over('highest', 'slim', 'off');
  console.log(`- slim over off, a minute after the load: ${both(rest)} (at most ${MOST_AT_REST})`);
  console.log(`- slim over off, at the highest: ${both(peak)} (at most ${MOST_AT_THE_PEAK})`);
  const rests = rest.every((n) => n <= MOST_AT_REST);
  const inside = rests && peak.every((n) => n <= MOST_AT_THE_PEAK);
  if (memory) return inside;

  const capped = over('own', 'slimcap', 'offcap');
  const today = over('own', 'slimcap', 'off');
  console.log(`- slim with the cap over off with the cap: ${both(capped)} (under ${MOST_AT_REST})`);
  console.log(`- slim with the cap against today's off: ${both(today)} (under 0)`);
  if (inside) console.log('\n**Rule a: slim alone, no cap.**');
  else if (rests) console.log('\n**Rule c: stop and talk, the peak is too high.**');
  else if (capped.every((n) => n < MOST_AT_REST) && today.every((n) => n < 0))
    console.log('\n**Rule b: slim with the cap, only where tracing is on.**');
  else console.log('\n**Rule c: stop and talk.**');
  return inside;
}

const sizes = [...new Set(rows.map((r) => r.memory))].sort((a, b) => (a ? 1 : 0) - (b ? 1 : 0));
const verdicts = sizes.map(judge);
if (verdicts.length > 1 && verdicts.every((v) => v !== null))
  console.log(
    new Set(verdicts).size > 1
      ? '\n**The small containers answer differently: talk before anyone adds a cap.**'
      : '\nThe small containers give the same answer.',
  );
