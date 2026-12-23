// usage: node relay.cjs <port> <database's port> <ms>. Passes the database on, each of its answers held back, as one far away or busy would answer.
const net = require('node:net');

const [port, database, ms] = process.argv.slice(2).map(Number);

net
  .createServer((app) => {
    const db = net.connect(database, '127.0.0.1');
    app.setNoDelay(true);
    db.setNoDelay(true);
    app.pipe(db);
    db.on('data', (data) => setTimeout(() => app.writable && app.write(data), ms));
    db.on('close', () => setTimeout(() => app.destroy(), ms));
    app.on('close', () => db.destroy());
    for (const socket of [app, db]) socket.on('error', () => socket.destroy());
  })
  .listen(port, '127.0.0.1');
