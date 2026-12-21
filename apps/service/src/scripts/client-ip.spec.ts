import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SCRIPT = join(__dirname, '../../../../docker/all-in-one/client-ip.sh');

function clientIpFrom(env: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'sarati-client-ip-'));
  try {
    const run = spawnSync(
      '/bin/sh',
      [
        '-c',
        '. "$SCRIPT" && client_ip_from && printf "%s|%s" "$SARATI_CADDY_TRUSTED_PROXIES" "$SARATI_CADDY_CLIENT_IP"',
      ],
      { cwd: dir, env: { PATH: process.env.PATH ?? '/usr/bin:/bin', SCRIPT, ...env }, encoding: 'utf8' },
    );
    return { status: run.status, stdout: run.stdout, stderr: run.stderr, ran: existsSync(join(dir, 'RAN')) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("the one-container image's client-ip.sh, which decides how its Caddy reads a visitor's address", () => {
  it('leaves the proxy as it was without SARATI_CLIENT_IP_HEADER: the listed ranges, read right to left', () => {
    expect(clientIpFrom({})).toMatchObject({ status: 0, stdout: '|trusted_proxies_strict' });
    expect(clientIpFrom({ SARATI_CLIENT_IP_HEADER: '' })).toMatchObject({
      status: 0,
      stdout: '|trusted_proxies_strict',
    });
    expect(clientIpFrom({ SARATI_TRUSTED_PROXIES: '173.245.48.0/20 2400:cb00::/32' })).toMatchObject({
      status: 0,
      stdout: '173.245.48.0/20 2400:cb00::/32|trusted_proxies_strict',
    });
  });

  it('reads the named header from whoever connects when no range is listed', () => {
    expect(clientIpFrom({ SARATI_CLIENT_IP_HEADER: 'X-Real-IP' })).toMatchObject({
      status: 0,
      stdout: '0.0.0.0/0 ::/0|client_ip_headers X-Real-IP',
    });
  });

  it('treats ranges of only spaces as none listed, so the header is still read', () => {
    expect(
      clientIpFrom({ SARATI_CLIENT_IP_HEADER: 'X-Real-IP', SARATI_TRUSTED_PROXIES: ' \t ' }),
    ).toMatchObject({
      status: 0,
      stdout: '0.0.0.0/0 ::/0|client_ip_headers X-Real-IP',
    });
  });

  it('reads the named header only from the listed ranges when there are some', () => {
    expect(
      clientIpFrom({ SARATI_CLIENT_IP_HEADER: 'X-Real-IP', SARATI_TRUSTED_PROXIES: '10.0.0.0/8' }),
    ).toMatchObject({
      status: 0,
      stdout: '10.0.0.0/8|client_ip_headers X-Real-IP',
    });
  });

  it.each(['X-Forwarded-For', 'x-forwarded-for', 'X-FORWARDED-FOR', 'Forwarded', 'forwarded'])(
    'refuses %j, a header a visitor can add to',
    (header) => {
      const run = clientIpFrom({ SARATI_CLIENT_IP_HEADER: header });
      expect(run).toMatchObject({ status: 1, stdout: '' });
      expect(run.stderr).toContain('SARATI_CLIENT_IP_HEADER');
      expect(run.stderr).toContain('SARATI_TRUSTED_PROXIES');
    },
  );

  it.each([
    'X-Real-IP X-Forwarded-For',
    'X-Real-IP,X-Forwarded-For',
    ' X-Real-IP',
    'X-Real-IP\n',
    '#X-Real-IP',
    '`X-Real-IP`',
    '"X-Real-IP"',
    '{$HOME}',
    '}',
    'X_Real_IP',
    'X.Real.IP',
    'X-Réal-IP',
    '$(touch RAN)',
    '`touch RAN`',
  ])('refuses %j, which is not one header name of letters, digits and hyphens', (header) => {
    const run = clientIpFrom({ SARATI_CLIENT_IP_HEADER: header });
    expect(run).toMatchObject({ status: 1, stdout: '', ran: false });
    expect(run.stderr).toContain('SARATI_CLIENT_IP_HEADER must be one header name');
  });
});
