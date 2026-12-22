// Loaded first in every form, also with tracing off, so what it costs is the same everywhere.
const v8 = require('node:v8');
const vm = require('node:vm');

const tracing = process.env.M_RECEIVER ? require('./tracing.cjs') : null;

const area = (name) => v8.getHeapSpaceStatistics().find((s) => s.space_name === name).physical_space_size;

// Not SIGUSR2: Nest takes that one for a stop.
process.on('SIGWINCH', async () => {
  const areas = { newArea: area('new_space'), oldArea: area('old_space') };
  v8.setFlagsFromString('--expose-gc');
  const gc = vm.runInNewContext('gc');
  gc();
  gc();
  const { heapUsed, external } = process.memoryUsage();
  const options = process.env.NODE_OPTIONS ?? '';
  const entries = await tracing?.delivered();
  console.log(`MEASURED ${JSON.stringify({ ...areas, used: heapUsed + external, options, ...entries })}`);
});

if (process.env.M_STEP_CALLS) {
  const { OutputCappedDurableStep } = require(`${process.cwd()}/dist/runtime/output-capped-durable-step.js`);
  const { run } = OutputCappedDurableStep.prototype;
  OutputCappedDurableStep.prototype.run = function (name, body) {
    const calling = async () => {
      await (await fetch(process.env.M_STEP_CALLS)).text();
      return body();
    };
    const asked = name.endsWith('-call') ? calling : body;
    return run.call(this, name, tracing ? () => tracing.step(asked) : asked);
  };
}
