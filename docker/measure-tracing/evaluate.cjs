// usage: node evaluate.cjs <file.jsonl>… . Prints Markdown. The rule and what counts as calm were fixed before the first number.
const { readFileSync } = require('node:fs');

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
  'requestsCpu',
  'runsCpu',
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

const groupOf = (r) =>
  `${r.memory ? `Each container limited to ${r.memory}` : 'No memory limit, as our compose file starts them'}${r.databaseMs ? `, every answer of the database ${r.databaseMs} ms later` : ''}`;
for (const group of new Set(rows.map(groupOf))) {
  const here = rows.filter((r) => groupOf(r) === group);
  const forms = [...new Set(here.map((r) => r.form))];
  const of = (process, form, field) =>
    here
      .filter((r) => calm(r) && r.process === process && r.form === form)
      .map((r) => r[field])
      .filter((v) => v !== undefined);
  console.log(`\n## ${group}\n`);
  table(here, of, forms);

  const few = forms.filter((form) => PROCESSES.some((p) => of(p, form, 'own').length < FEWEST));
  if (few.length) {
    console.log(`Fewer than ${FEWEST} calm slots for ${few.join(', ')}: no result yet.`);
    continue;
  }
  const over = (field, form) =>
    PROCESSES.map((p) => median(of(p, form, field)) - median(of(p, 'off', field)));
  for (const form of forms.filter((f) => f !== 'off')) {
    console.log(
      `- ${form} over off, at the highest: ${both(over('highest', form))} (at most ${MOST_AT_THE_PEAK})`,
    );
    console.log(`- ${form} over off, a minute after the load: ${both(over('own', form))}`);
  }
  // Every slot counts for this one, calm or not.
  const lost = here.filter((r) => r.form === 'on').reduce((sum, r) => sum + r.lost, 0);
  const inside = over('highest', 'on').every((n) => n <= MOST_AT_THE_PEAK);
  console.log(`- tracing lost ${lost} of the entries it keeps, in all slots together (at most 0)`);
  console.log(
    lost === 0 && inside
      ? '\n**Holds: nothing kept is lost, and the peak stays inside the limit.**'
      : `\n**Does not hold: ${[lost ? 'entries were lost' : '', inside ? '' : 'the peak is too high'].filter(Boolean).join(' and ')}.**`,
  );
}
