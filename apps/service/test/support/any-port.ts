import { Server } from 'node:net';

// Preloaded into a service under test, whose config refuses PORT=0: listening on its PORT takes a port the system gives.
const told = Number(process.env.PORT);
const { listen } = Server.prototype as unknown as { listen: (...args: unknown[]) => Server };
Server.prototype.listen = function (this: Server, ...args: unknown[]) {
  return listen.apply(this, args[0] === told ? [0, ...args.slice(1)] : args);
};
