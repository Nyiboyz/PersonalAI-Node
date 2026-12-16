# Security Policy

PersonalAI Node is designed for a private VM/VPS, not for direct public
internet exposure.

## Keep private

- Keep the Cloudflare Worker edition repository private.
- Never commit `.env`, provider API keys, Telegram bot tokens,
  `NODE_PAIRING_SECRET`, InstaBox API keys, Twingate tokens, Tailscale auth
  keys, backups, chats, uploaded files, or Docker volume data.
- `NODE_PAIRING_SECRET` is password/RCE-grade: Fleet jobs can run tools on a
  node. Treat it like a root password. If it leaks, rotate it in the private
  Worker and update every node immediately.
- Do not screenshot secret values or paste them into issues, chats, commits,
  or logs.

## Network exposure

- The app binds to `127.0.0.1:8787` by default.
- Fleet uses outbound polling to the private Worker; it needs no inbound
  ports, public IP, Twingate, or Tailscale.
- For direct web UI access use localhost, a trusted LAN, Twingate, or
  Tailscale. Never port-forward `8787` to the internet.
- Ollama has no published host port in the default Compose file.

## Execution risk

Browser, sandbox shell, custom JavaScript/webhook tools, MCP connectors and
Fleet jobs are powerful. Keep approval policies conservative, run the Node in
an isolated VM, do not mount host home directories or cloud credentials into
containers, and only connect MCP/custom tools you trust.

## Reporting

If you find a security issue, do not publish secrets or exploit details in a
public issue. Contact the repository owner privately through GitHub first and
include affected version, impact, and reproduction steps without credentials.
