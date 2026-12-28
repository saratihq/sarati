// What docker/check-backup.sh puts beside a Sarati that makes backups: a door in front of the storage that can refuse or hold an upload, and a mail server that can refuse a message.
import { appendFileSync, readFileSync } from 'node:fs';
import { createServer as createHttpServer, request } from 'node:http';
import { createServer as createTcpServer } from 'node:net';

const said = (file) => {
  try {
    return readFileSync(file, 'utf8').trim();
  } catch {
    return '';
  }
};

// /tmp/storage holds `refuse 3` or `hold 3`: what happens to every upload of data after the third.
let mode = '';
let uploads = 0;
createHttpServer((req, res) => {
  const now = said('/tmp/storage');
  if (now !== mode) [mode, uploads] = [now, 0];
  if (req.method === 'PUT' && req.url.includes('/data/')) uploads += 1;
  const [what, after] = mode.split(' ');
  const over = mode !== '' && uploads > Number(after);
  if (over && what === 'hold') return void console.log('holding an upload');
  if (over) {
    req.resume();
    res.writeHead(403, { 'content-type': 'application/xml' });
    return void res.end('<?xml version="1.0"?><Error><Code>AccessDenied</Code><Message>Refused</Message></Error>');
  }
  const { method, url: path, headers } = req;
  const onward = request({ host: '127.0.0.1', port: 7070, method, path, headers }, (answer) => {
    res.writeHead(answer.statusCode, answer.rawHeaders);
    answer.pipe(res);
  });
  onward.on('error', () => res.destroy());
  req.pipe(onward);
}).listen(7071, '127.0.0.1');

// Every message goes to /tmp/mails, decoded, unless /tmp/refuse-mail is there.
const decoded = (text) =>
  Buffer.from(
    text.replace(/=\r\n/g, '').replace(/=([0-9A-F]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16))),
    'latin1',
  ).toString('utf8');
createTcpServer((socket) => {
  let text = '';
  let inData = false;
  const answer = (line) => socket.write(`${line}\r\n`);
  socket.on('error', () => {});
  socket.on('data', (chunk) => {
    text += chunk.toString('latin1');
    for (;;) {
      const end = text.indexOf(inData ? '\r\n.\r\n' : '\r\n');
      if (end < 0) return;
      const part = text.slice(0, end);
      text = text.slice(end + (inData ? 5 : 2));
      if (inData) {
        appendFileSync('/tmp/mails', `${decoded(part)}\n=== end of message\n`);
        inData = false;
        answer('250 kept');
      } else if (/^DATA/i.test(part)) {
        inData = said('/tmp/refuse-mail') === '';
        answer(inData ? '354 go on' : '451 not now');
      } else if (/^QUIT/i.test(part)) socket.end('221 bye\r\n');
      else answer('250 ok');
    }
  });
  answer('220 mail');
}).listen(2525, '127.0.0.1');
console.log('ready');
