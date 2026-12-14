import { createHmac } from 'node:crypto';

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function bytesOf(base32: string): Buffer {
  const bits = [...base32.replace(/=+$/, '').toUpperCase()]
    .map((char) => ALPHABET.indexOf(char).toString(2).padStart(5, '0'))
    .join('');
  const whole = bits.slice(0, bits.length - (bits.length % 8));
  return Buffer.from(whole.match(/.{8}/g)!.map((byte) => parseInt(byte, 2)));
}

/** The RFC 6238 code an authenticator app shows for `secret` (base32) at the 30-second step `step`, written apart from the service's so each checks the other. */
export function totpAt(secret: string, step: number, digits = 6): string {
  const counter = Buffer.alloc(8);
  counter.writeUInt32BE(Math.floor(step / 2 ** 32), 0);
  counter.writeUInt32BE(step % 2 ** 32, 4);
  const mac = createHmac('sha1', bytesOf(secret)).update(counter).digest();
  const at = mac[mac.length - 1]! & 0xf;
  const value = ((mac[at]! & 0x7f) << 24) | (mac[at + 1]! << 16) | (mac[at + 2]! << 8) | mac[at + 3]!;
  return (value % 10 ** digits).toString().padStart(digits, '0');
}

/** The 30-second step now. */
export const stepNow = (): number => Math.floor(Date.now() / 30_000);

/** The code an authenticator app shows for `secret` now. */
export const totpNow = (secret: string): string => totpAt(secret, stepNow());

/** A code no step from two before now to two after proves for `secret`, so it stays wrong across a step boundary. */
export function wrongTotpNow(secret: string): string {
  const near = new Set([-2, -1, 0, 1, 2].map((offset) => totpAt(secret, stepNow() + offset)));
  const code = (n: number): string => String(n % 1_000_000).padStart(6, '0');
  let wrong = Number(totpNow(secret)) + 500_000;
  while (near.has(code(wrong))) wrong += 1;
  return code(wrong);
}
