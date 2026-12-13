# Throwaway-domain list provenance

[`disposable-email-domains.txt`](disposable-email-domains.txt) holds every domain of
disposable-email-domains' `disposable_email_blocklist.conf` (commit `b1f44bca`, sha256
`24c56d590a66d26d31210c65c1ba91a0fcde04834a0e3c067fe2d8aac869a5df`), in ASCII, deduplicated and
sorted. An instance with `OPEN_SIGNUP=true` refuses a sign-up from an address at one of them, or below
one. Regenerate it with
`pnpm --filter @sarati/service data:disposable-domains <disposable_email_blocklist.conf>`.

disposable-email-domains: https://github.com/disposable-email-domains/disposable-email-domains,
dedicated to the public domain under CC0 1.0 Universal
(https://creativecommons.org/publicdomain/zero/1.0/). No attribution is required; this note records
where the list came from.
