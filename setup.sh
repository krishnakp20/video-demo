#!/usr/bin/env bash
# Usage: sudo bash setup.sh                    internet, free sslip.io name based on the server's public IP
#        sudo bash setup.sh video.example.com  internet, own domain
#        sudo bash setup.sh local [ip]         office network only, for testing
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

LOCAL=; TURN=; NOTE=
LAN=$(ip -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p' || true)
if [ "${1:-}" = local ]; then
  LOCAL=1; DOMAIN=${2:-$LAN}
  [[ "$DOMAIN" =~ ^[0-9]+(\.[0-9]+){3}$ ]] || { echo "Could not find the local IP. Run: sudo bash setup.sh local 192.168.x.x"; exit 1; }
else
  IP=$(curl -4 -fsS --max-time 10 https://api.ipify.org || true)
  DOMAIN=${1:-}
  if [ -z "$DOMAIN" ]; then
    [ -n "$IP" ] || { echo "Could not find the public IP. Run again with a domain name."; exit 1; }
    DOMAIN="${IP//./-}.sslip.io"
  fi
  # Backup video route on port 443 for customers on strict networks. It needs its own name.
  if [ -n "$IP" ] && [[ " $(getent ahostsv4 "turn.$DOMAIN" | awk '{print $1}' | tr '\n' ' ') " == *" $IP "* ]]; then TURN="turn.$DOMAIN"
  else NOTE="Backup route on port 443 is OFF. Point a DNS A record for turn.$DOMAIN to ${IP:-this server}, then run this again."; fi
fi

docker compose down >/dev/null 2>&1 || true
if ss -ltnH | awk '{print $4}' | grep -E ':(80|443|3000|5349|6390|7880|7881|7980)$' >/dev/null; then
  echo "One of these ports is already in use: 80, 443, 3000, 5349, 6390, 7880, 7881, 7980."
  ss -ltnp | grep -E ':(80|443|3000|5349|6390|7880|7881|7980) ' || true
  echo "Stop that program (often apache2 or nginx), then run this again."; exit 1
fi

KEEP=; PASS=
if [ -f .env ]; then
  KEEP=$(sed -n 's/^KEEP_DAYS=//p' .env); PASS=$(sed -n 's/^ADMIN_PASSWORD=//p' .env)
  [ -n "$PASS" ] || PASS=$(sed -n 's/^AGENT_PASSWORD=//p' .env) # older versions
fi
if [ ${#PASS} -lt 10 ]; then PASS=$(openssl rand -hex 8); fi # new install, or too easy to guess
KEY=demo$(openssl rand -hex 4); SECRET=$(openssl rand -hex 32)
if [ -n "$LOCAL" ]; then EXTERNAL=false; else EXTERNAL=true; fi

umask 077
cat > .env <<X
ADMIN_PASSWORD=$PASS
LIVEKIT_KEY=$KEY
LIVEKIT_SECRET=$SECRET
PUBLIC_URL=https://$DOMAIN
KEEP_DAYS=${KEEP:-90}
X
# Recording service. Tracks are saved as they are, without re-encoding, so each one needs little CPU.
cat > egress.env <<X
LIVEKIT_API_KEY=$KEY
LIVEKIT_API_SECRET=$SECRET
LIVEKIT_WS_URL=ws://127.0.0.1:7880
EGRESS_CONFIG_BODY={"insecure":true,"redis":{"address":"127.0.0.1:6390"},"cpu_cost":{"track_cpu_cost":0.1,"track_memory_cost":0.2}}
X

write_config() { # writes livekit.yaml and Caddyfile, with the port 443 backup route if TURN is set
  rm -f livekit.yaml Caddyfile # recreated, so old, wider permissions do not stay
  {
    cat <<X
port: 7880
bind_addresses: ["127.0.0.1"]
rtc:
  tcp_port: 7881
  udp_port: 7882
  use_external_ip: $EXTERNAL
  advertise_internal_ip: $EXTERNAL
  skip_external_ip_validation: $EXTERNAL
redis:
  address: 127.0.0.1:6390
room:
  auto_create: false
webhook:
  api_key: $KEY
  urls: ["http://127.0.0.1:3000/hook"]
keys:
  $KEY: $SECRET
X
    if [ -z "$LOCAL" ]; then echo "turn:"; echo "  enabled: true"; echo "  udp_port: 3478"; fi
    # Behind a router, the backup route reaches the video service at the server's own local address
    if [ -z "$LOCAL" ] && [ -n "$LAN" ] && [ "$LAN" != "$IP" ]; then echo "  allow_restricted_peer_cidrs: [\"$LAN/32\"]"; fi
    if [ -n "$TURN" ]; then cat <<X
  domain: $TURN
  tls_port: 5349
  external_tls: true
  proxy_protocol: true
X
    fi
  } > livekit.yaml
  {
    if [ -n "$TURN" ]; then cat <<X
{
  servers {
    listener_wrappers {
      layer4 {
        @turn tls sni $TURN
        route @turn {
          tls
          proxy {
            proxy_protocol v2
            upstream 127.0.0.1:5349
          }
        }
      }
      tls
    }
  }
}
https://$TURN {
  respond 404
}
X
    fi
    echo "https://$DOMAIN {"
    if [ -n "$LOCAL" ]; then echo "  tls internal"; fi
    cat <<X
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
  } > Caddyfile
}
write_config
mkdir -p data/raw caddy-data; chown -R 1000:1000 data; chmod -R go-rwx data caddy-data
chmod 777 data/raw # written by the recording service under its own user; data itself stays private
check_caddy() { docker compose run --rm --no-deps -T caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile </dev/null; }
echo "Downloading and preparing the software (several minutes the first time)..."
docker compose pull -q --ignore-buildable && docker compose build -q || { echo "The software could not be downloaded or built. Nothing was started."; exit 1; }
echo "Testing the recording tools..."
docker compose run --rm --no-deps -T app node recorder.js selftest </dev/null || { echo "Calls could not be recorded, so nothing was started. Send the message above to your developer."; exit 1; }
if [ -n "$TURN" ] && ! check_caddy >/dev/null 2>&1; then
  TURN=; NOTE="Backup route on port 443 is OFF: the web server did not accept its settings."; write_config
fi
if ! OUT=$(check_caddy 2>&1); then echo "$OUT" | tail -5; echo "The web server could not be checked. Nothing was started."; exit 1; fi

umask 022
if command -v ufw >/dev/null && ufw status | grep "Status: active" >/dev/null; then
  ufw allow 80/tcp; ufw allow 443/tcp; ufw allow 7881/tcp; ufw allow 7882/udp
  if [ -z "$LOCAL" ]; then ufw allow 3478/udp; fi
fi
docker compose up -d --force-recreate
if [ -n "$LOCAL" ]; then INSECURE=-k; TRIES=20; echo "Starting..."
else INSECURE=; TRIES=40; echo "Waiting for the secure certificate (up to 2 minutes)..."; fi
# Checked from inside, as many routers block their own public address. A valid certificate means the internet reached port 80 or 443.
OK=; for _ in $(seq $TRIES); do curl $INSECURE -fsS --max-time 5 --resolve "$DOMAIN:443:127.0.0.1" "https://$DOMAIN/health" >/dev/null 2>&1 && { OK=1; break; }; sleep 3; done
echo
if [ -n "$OK" ]; then echo "READY"
elif [ -n "$LOCAL" ]; then echo "NOT REACHABLE. See: docker compose logs"
else echo "NOT REACHABLE YET. Check that ports 80 and 443 are open to the internet, then see: docker compose logs caddy"; fi
echo "Agent page : https://$DOMAIN/agent"
echo "Username   : admin   (then add a login for each agent under Users)"
echo "Password   : $PASS"
if [ -n "$LOCAL" ]; then echo "Office network only. Browsers show a security warning on first use."
elif [ -n "$TURN" ]; then echo "Backup route on port 443 is ON ($TURN)."
else echo "$NOTE"; fi
if [ -z "$LOCAL" ] && [ -n "$LAN" ] && [ "$LAN" != "${IP:-}" ]; then
  echo "This server is behind a router. Forward TCP 80, 443, 7881 and UDP 7882, 3478 to $LAN."
  echo "If the page does not open inside the office, point $DOMAIN to $LAN in the office DNS or router."
fi
