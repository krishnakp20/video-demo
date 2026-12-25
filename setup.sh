#!/usr/bin/env bash
# Usage: sudo bash setup.sh [your.domain.com]
# With no domain, a free sslip.io name based on the server's public IP is used.
set -euo pipefail
cd "$(dirname "$0")"
[ "$(id -u)" = 0 ] || { echo "Please run: sudo bash setup.sh"; exit 1; }
command -v curl >/dev/null || { apt-get update && apt-get install -y curl; }
if ! docker compose version >/dev/null 2>&1; then
  echo "Installing Docker..."
  apt-get update
  if command -v docker >/dev/null; then apt-get install -y docker-compose-v2 || apt-get install -y docker-compose-plugin
  else apt-get install -y docker.io docker-compose-v2; fi
fi
IP=$(curl -4 -fsS --max-time 10 https://api.ipify.org || true)
DOMAIN=${1:-}
if [ -z "$DOMAIN" ]; then
  [ -n "$IP" ] || { echo "Could not find the public IP. Run again with a domain name."; exit 1; }
  DOMAIN="${IP//./-}.sslip.io"
fi
docker compose down >/dev/null 2>&1 || true
if ss -ltnH | awk '{print $4}' | grep -qE ':(80|443|3000|7880|7881)$'; then
  echo "One of these ports is already in use: 80, 443, 3000, 7880, 7881."
  ss -ltnp | grep -E ':(80|443|3000|7880|7881) ' || true
  echo "Stop that program (often apache2 or nginx), then run this again."; exit 1
fi
KEEP=
if [ -f .env ]; then KEEP=$(sed -n 's/^KEEP_DAYS=//p' .env); PASS=$(sed -n 's/^AGENT_PASSWORD=//p' .env); else PASS=$(openssl rand -hex 6); fi
KEY=demo$(openssl rand -hex 4); SECRET=$(openssl rand -hex 32)
umask 077
cat > .env <<X
AGENT_PASSWORD=$PASS
LIVEKIT_KEY=$KEY
LIVEKIT_SECRET=$SECRET
PUBLIC_URL=https://$DOMAIN
KEEP_DAYS=${KEEP:-90}
X
umask 022
cat > livekit.yaml <<X
port: 7880
bind_addresses: ["127.0.0.1"]
rtc:
  tcp_port: 7881
  udp_port: 7882
  use_external_ip: true
keys:
  $KEY: $SECRET
X
chmod 644 livekit.yaml
cat > Caddyfile <<X
$DOMAIN {
  handle /rtc* {
    reverse_proxy 127.0.0.1:7880 {
      header_up -Authorization
    }
  }
  handle {
    reverse_proxy 127.0.0.1:3000
  }
}
X
mkdir -p data caddy-data; chown -R 1000:1000 data
if command -v ufw >/dev/null && ufw status | grep -q "Status: active"; then
  ufw allow 80/tcp; ufw allow 443/tcp; ufw allow 7881/tcp; ufw allow 7882/udp
fi
docker compose up -d
echo "Waiting for the secure certificate (up to 2 minutes)..."
OK=; for _ in $(seq 40); do curl -fsS --max-time 5 "https://$DOMAIN/health" >/dev/null 2>&1 && { OK=1; break; }; sleep 3; done
echo
if [ -n "$OK" ]; then echo "READY"; else echo "NOT REACHABLE YET. Check that ports 80 and 443 are open to the internet, then see: docker compose logs caddy"; fi
echo "Agent page : https://$DOMAIN/agent"
echo "Username   : agent"
echo "Password   : $PASS"
