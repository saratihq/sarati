import { Server } from 'node:net';

// Preloaded into a service under test: told to listen on its PORT, it listens on one the system gives it as it binds, so
// none is ever chosen for it that another process could be given first. Its config refuses PORT=0, an earlier release's too.
const told = Number(process.env.PORT);
const { listen } = Server.prototype as unknown as { listen: (...args: unknown[]) => Server };
Server.prototype.listen = function (this: Server, ...args: unknown[]) {
  return listen.apply(this, args[0] === told ? [0, ...args.slice(1)] : args);
};
