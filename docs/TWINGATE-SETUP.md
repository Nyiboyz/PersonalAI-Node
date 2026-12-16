# Twingate access (Tailscale is blocked in Myanmar)

1. twingate.com -> sign up -> Admin Console.
2. Remote Networks -> Add -> name "Home/Proxmox".
3. Add Connector -> Docker -> copy TWINGATE_NETWORK, ACCESS_TOKEN,
   REFRESH_TOKEN into .env next to docker-compose.yml (never share/commit).
4. Add Resource: address `personalai-app`, port `8787`, protocol TCP.
   (Connector and app share the Compose network, so the name resolves.)
   Alternative resource: VM LAN IP, port 8787 — then also change app port
   binding from 127.0.0.1 to LAN as documented in README (LAN access).
5. Start: `docker compose --profile twingate up -d`
   (Portainer: add TWINGATE_* env vars, enable profile via stack env
   COMPOSE_PROFILES=twingate if your Portainer version supports it.)
6. Install Twingate app on phone/laptop, sign in, turn on.
7. Browser: http://personalai-app:8787

Security: connector dials out only, no inbound port-forward. App login
still required. Revoke connector tokens in Twingate Admin if leaked.
