# Security

- Keep the Worker repo private; this Node repo contains no secrets.
- `NODE_PAIRING_SECRET` is RCE-grade: never commit or share it. It lives
  only in Cloudflare Worker secrets and each node's `.env` (chmod 600).
- Never port-forward 8787 to the internet. Fleet bridge is outbound-only;
  use Twingate/LAN/localhost for the web UI.
- Run nodes in an isolated VM; sandbox shell tools are approval-gated
  but real. No host mounts.
- Report issues privately to the owner.
