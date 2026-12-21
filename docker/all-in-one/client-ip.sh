# Sourced by boot.sh: the two lines the bundled Caddyfile reads the visitor's address by, or a refusal naming the setting.
client_ip_from() {
  if [ -z "${SARATI_CLIENT_IP_HEADER:-}" ]; then
    SARATI_CADDY_TRUSTED_PROXIES="${SARATI_TRUSTED_PROXIES:-}"
    SARATI_CADDY_CLIENT_IP=trusted_proxies_strict
  else
    case "$SARATI_CLIENT_IP_HEADER" in
      *[!0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz-]*)
        echo 'sarati: SARATI_CLIENT_IP_HEADER must be one header name of letters, digits and hyphens, like X-Real-IP.' >&2
        return 1
        ;;
      [Xx]-[Ff][Oo][Rr][Ww][Aa][Rr][Dd][Ee][Dd]-[Ff][Oo][Rr] | [Ff][Oo][Rr][Ww][Aa][Rr][Dd][Ee][Dd])
        echo "sarati: SARATI_CLIENT_IP_HEADER cannot be $SARATI_CLIENT_IP_HEADER, which a visitor can add to: list the proxy in SARATI_TRUSTED_PROXIES instead." >&2
        return 1
        ;;
    esac
    case "${SARATI_TRUSTED_PROXIES:-}" in
      *[![:space:]]*) SARATI_CADDY_TRUSTED_PROXIES=$SARATI_TRUSTED_PROXIES ;;
      *) SARATI_CADDY_TRUSTED_PROXIES='0.0.0.0/0 ::/0' ;;
    esac
    SARATI_CADDY_CLIENT_IP="client_ip_headers $SARATI_CLIENT_IP_HEADER"
  fi
  export SARATI_CADDY_TRUSTED_PROXIES SARATI_CADDY_CLIENT_IP
}
