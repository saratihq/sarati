---
title: Your own domain
description: Move from http://localhost:8080 to https://sarati.example.com, so your team can use it.
---

The installer leaves Sarati at `http://localhost:8080`. For a team it needs a name and `https`. Sarati
doesn't hold certificates itself, so a proxy in front of it does. This page uses
[Caddy](https://caddyserver.com/docs/install) on the same server, because it gets and renews the
certificate by itself.

Before you start, point the name's DNS record at the server and open ports 80 and 443. Caddy needs
both to get the certificate.

## 1. Tell Sarati its address

In the `.env` of your `sarati` directory, change these two lines:

```bash
SARATI_URL=https://sarati.example.com
SARATI_PORT=127.0.0.1:8080
```

```bash
cd sarati && docker compose up -d
```

- **`SARATI_URL`** is the only address you set. Links in emails, the address agents sign in to, and the ones
  Google, GitHub and your own OAuth apps send people back to all follow it. Write it without a path. If you once
  set `PUBLIC_BASE_URL` for a tunnel, remove that line, or webhooks and agents keep the tunnel's address.
- **`127.0.0.1:`** closes the plain port to other machines, so everyone comes through `https`. Without
  it, signing in at `http://<your-server>:8080` seems to work and ends after about ten minutes, because
  the browser won't keep the cookie that renews it.

If you started Sarati with `docker run`, there is no `.env`. Remove the container and start it again with the same
`-v`, the port as `-p 127.0.0.1:8080:8080`, and each setting on this page as `-e NAME=value`.

## 2. Put Caddy in front

This is the whole `Caddyfile`, usually `/etc/caddy/Caddyfile`:

```text
sarati.example.com {
	reverse_proxy 127.0.0.1:8080
}
```

```bash
sudo systemctl reload caddy
```

Caddy also sends `http://` on to `https://`.

**Another proxy** works too if it adds the visitor to `X-Forwarded-For`, which nginx does only if you set it.
In nginx, also raise `client_max_body_size` to `2m`, the largest request Sarati takes by default, and
`proxy_read_timeout`, as the AI composer sends nothing until the model does.
For a server without open ports, see [A Cloudflare Tunnel](/operate/configuration/#a-cloudflare-tunnel).

## 3. Let Sarati see who is visiting

Every request now reaches Sarati from Caddy. Until you list Caddy's address, all visitors count as one.
Open `https://sarati.example.com`, then look for the address Sarati saw:

```bash
cd sarati && docker compose logs --tail 100 | grep client_ip
```

Put the `client_ip` of the newest line into `.env`, for example:

```bash
SARATI_TRUSTED_PROXIES=172.18.0.1
```

Run `docker compose up -d` and open the page again. The newest line now shows your own address. Look again
after a `docker compose down`: Docker then makes a new network, and the address can change.

An address listed here can claim to be any visitor. That is safe only while the port is closed to others,
as in step 1. [Behind another proxy](/operate/configuration/#behind-another-proxy) has the details.

## 4. Update what still has the old address

- **People** sign in once more, as a sign-in belongs to one address.
- **Agents that signed in** have to be connected again. One that uses a key keeps it and needs only the new
  URL, `https://sarati.example.com/mcp`.
- **Sign-in with [Google or GitHub](/operate/configuration/#sign-in-with-google-and-github), or your own
  [identity provider](/operate/configuration/#single-sign-on):** register the new callback address there. With
  any of them set up, Sarati doesn't start on a plain `http` name.
- **Your own OAuth apps:** register `https://sarati.example.com/integrations/callback`.
- **Webhooks:** those Sarati registered with an app move by themselves as it starts, or once the account that
  registered them is active again. Change the ones you
  entered somewhere yourself, [Composio's](/build/connections/#inbound-app-triggers-need-a-public-url) included.

## Check it

1. Sign in at `https://sarati.example.com` and reload the page. You are still signed in.
2. Ask Sarati for its own address. The answer starts with `{"resource":"https://sarati.example.com/mcp"`:

   ```bash
   curl https://sarati.example.com/.well-known/oauth-protected-resource/mcp
   ```

3. From another machine, `http://<your-server>:8080` doesn't answer.
4. If you use an OAuth app of your own, connect it once. Its window closes by itself, and the connection is
   there.

## The two mistakes that cost the most time

**Only the proxy is new.** You can sign in at the new name even if `SARATI_URL` is still
`http://localhost:8080`, so it looks finished. But emails, agents and your own OAuth apps are still
given `localhost`. Check 2 shows it. The same happens after `docker compose restart`, which doesn't read `.env` again. Use
`docker compose up -d`.

**Nobody can sign in: "Too many requests".** Sarati allows five sign-ins a minute from one address. If
step 3 is missing, that is five for the whole team, and one person's wrong tries lock everyone out for up to
a minute.
