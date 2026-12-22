// usage: node evaluate.cjs <file.jsonl>… . Prints Markdown. The rule and what counts as calm were fixed before the first number.
const { readFileSync } = require('node:fs');

const MOST = 40;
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

for (const memory of [...new Set(rows.map((r) => r.memory))]) {
  const here = rows.filter((r) => r.memory === memory);
  const forms = [...new Set(here.map((r) => r.form))];
  const of = (process, form, field) =>
    here
      .filter((r) => calm(r) && r.process === process && r.form === form)
      .map((r) => r[field])
      .filter((v) => v !== undefined);

  console.log(
    `\n## ${memory ? `Each container limited to ${memory}` : 'No memory limit, as our compose file starts them'}\n`,
  );
  for (const process of PROCESSES) {
    console.log(`**${process}**, medians of the calm slots, MB and ms\n`);
    console.log(`| form | slots | calm | ${FIELDS.join(' | ')} | own, each slot |`);
    console.log(`|---|---|---|${FIELDS.map(() => '---').join('|')}|---|`);
    for (const form of forms) {
      const slots = here.filter((r) => r.process === process && r.form === form).length;
      const own = of(process, form, 'own');
      const cells = FIELDS.map((field) => {
        const values = of(process, form, field);
        return values.length ? round(median(values)) : '';
      });
      console.log(`| ${form} | ${slots} | ${own.length} | ${cells.join(' | ')} | ${own.join(' ')} |`);
    }
    console.log('');
  }

  const over = (form, base) => PROCESSES.map((p) => median(of(p, form, 'own')) - median(of(p, base, 'own')));
  const few = forms.filter((form) => PROCESSES.some((p) => of(p, form, 'own').length < FEWEST));
  if (few.length) {
    console.log(`Fewer than ${FEWEST} calm slots for ${few.join(', ')}: no result yet.`);
    continue;
  }
  const slim = over('slim', 'off');
  console.log(`- slim over off: service ${signed(slim[0])} MB, agent ${signed(slim[1])} MB`);
  if (memory) continue;
  const capped = over('slimcap', 'offcap');
  const today = over('slimcap', 'off');
  console.log(
    `- slim with the cap over off with the cap: service ${signed(capped[0])} MB, agent ${signed(capped[1])} MB`,
  );
  console.log(
    `- slim with the cap against today's off: service ${signed(today[0])} MB, agent ${signed(today[1])} MB`,
  );
  if (slim.every((n) => n <= MOST)) console.log(`\n**Rule a: slim alone, no cap.**`);
  else if (capped.every((n) => n < MOST) && today.every((n) => n < 0))
    console.log(`\n**Rule b: slim with the cap, only where tracing is on.**`);
  else console.log(`\n**Rule c: stop and talk.**`);
}
