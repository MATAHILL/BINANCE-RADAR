#!/usr/bin/env bash
# Installs Pump Radar next to the other bots on the Vultr server. Safe to run again.
# It never touches /opt/titan_crypto, /opt/titan_pro or their services.
main() {
set -Eeuo pipefail
trap 'echo; echo "रुक गया (line $LINENO)। TITAN पर कोई असर नहीं हुआ। ऊपर का पूरा टेक्स्ट Claude को भेज दें."' ERR
REPO=https://github.com/MATAHILL/BINANCE-RADAR; BRANCH=vultr
DIR=/opt/pump_radar; DATA=/var/lib/pump-radar; PORT=8095
stop() { trap - ERR; echo; echo "रुक गया: $*"; echo "TITAN पर कोई असर नहीं हुआ। ऊपर का पूरा टेक्स्ट Claude को भेज दें."; exit 1; }
[ "$(id -u)" = 0 ] || stop "root से चलाएँ"
export DEBIAN_FRONTEND=noninteractive NEEDRESTART_SUSPEND=1 NEEDRESTART_MODE=l   # do not restart other services

echo "1/6  जाँच"
free -m | awk '/Mem:/{print "     खाली memory: "$7" MB"; if ($7<250) exit 1}' || stop "server पर memory कम है"
if ss -ltnpH "sport = :$PORT" | grep -q . && ! systemctl is-active -q pump-radar; then stop "port $PORT पहले से इस्तेमाल में है"; fi
curl -fsS -m 15 https://fapi.binance.com/fapi/v1/ping >/dev/null || stop "इस server से Binance नहीं खुल रहा"
owner=$(ss -ltnpH 'sport = :443' | grep -oE '"[^"]+"' | head -1 | tr -d '"' || true)
case "$owner" in caddy|nginx) ;; *) stop "443 पर '$owner' चल रहा है, Caddy या nginx नहीं";; esac
echo "     web server: $owner"
IP=$(curl -4 -fsS -m 10 https://api.ipify.org || hostname -I | awk '{print $1}')
NAME="radar-${IP//./-}.sslip.io"

echo "2/6  Node.js और code"
need=(); command -v git >/dev/null || need+=(git); command -v node >/dev/null || need+=(nodejs)
if ! command -v node >/dev/null || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 22 ]; then dpkg -s node-ws >/dev/null 2>&1 || need+=(node-ws); fi
if [ ${#need[@]} -gt 0 ]; then apt-get update -qq; apt-get install -y -qq --no-install-recommends --no-upgrade "${need[@]}" >/dev/null; fi
if [ -d $DIR/.git ]; then git -C $DIR fetch -q --depth 1 origin $BRANCH; git -C $DIR reset -q --hard FETCH_HEAD
else git clone -q --depth 1 -b $BRANCH $REPO $DIR; fi
id radar >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin radar
install -d -o radar -g radar -m 750 $DATA

echo "3/6  24 घंटे चलने वाली service"
cat > /etc/systemd/system/pump-radar.service <<EOF
[Unit]
Description=Pump Radar (scan and record only, no orders)
After=network-online.target
Wants=network-online.target
[Service]
User=radar
WorkingDirectory=$DIR
Environment=PORT=$PORT HOST=127.0.0.1 RADAR_DATA=$DATA
ExecStart=$(command -v node) $DIR/server.js
Restart=always
RestartSec=5
# TITAN always comes first
Nice=10
CPUQuota=40%
MemoryMax=300M
OOMScoreAdjust=800
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
ReadWritePaths=$DATA
InaccessiblePaths=-/opt/titan_crypto -/opt/titan_pro
[Install]
WantedBy=multi-user.target
EOF

echo "4/6  GitHub से अपने आप update"
cat > /usr/local/sbin/pump-radar-update <<EOF
#!/usr/bin/env bash
set -eu
cd $DIR
git fetch -q --depth 1 origin $BRANCH
old=\$(git rev-parse HEAD); new=\$(git rev-parse FETCH_HEAD)
[ "\$old" = "\$new" ] && exit 0
[ "\$(cat $DATA.bad 2>/dev/null || true)" = "\$new" ] && exit 0
git reset -q --hard "\$new"
if node --check server.js && systemctl restart pump-radar; then
  for i in \$(seq 24); do sleep 10; if curl -fsS -m 10 http://127.0.0.1:$PORT/health >/dev/null 2>&1; then echo "updated to \$new"; exit 0; fi; done
fi
echo "new version failed, going back to \$old"; echo "\$new" > $DATA.bad
git reset -q --hard "\$old"; systemctl restart pump-radar
EOF
chmod 755 /usr/local/sbin/pump-radar-update
cat > /etc/systemd/system/pump-radar-update.service <<EOF
[Unit]
Description=Pump Radar update from GitHub
[Service]
Type=oneshot
ExecStart=/usr/local/sbin/pump-radar-update
EOF
cat > /etc/systemd/system/pump-radar-update.timer <<EOF
[Unit]
Description=Pump Radar update check
[Timer]
OnBootSec=3min
OnUnitInactiveSec=2min
[Install]
WantedBy=timers.target
EOF
systemctl daemon-reload
systemctl enable -q pump-radar pump-radar-update.timer
systemctl restart pump-radar; systemctl start pump-radar-update.timer

echo "5/6  web address"
if [ "$owner" = caddy ]; then
  CF=/etc/caddy/Caddyfile; [ -f $CF ] || stop "$CF नहीं मिला"
  if ! grep -qF "$NAME" $CF; then
    BK=$CF.before-radar.$(date +%s); cp -a $CF "$BK"
    printf '\n%s {\n\tencode gzip\n\treverse_proxy 127.0.0.1:%s\n}\n' "$NAME" $PORT >> $CF
    if ! caddy validate --config $CF --adapter caddyfile >/tmp/caddy-radar.log 2>&1 || ! systemctl reload caddy; then
      cp -a "$BK" $CF; systemctl reload caddy || true; tail -5 /tmp/caddy-radar.log; stop "Caddy ने नया address नहीं लिया, पुरानी setting वापस लगा दी"
    fi
  fi
else
  command -v certbot >/dev/null || stop "nginx है पर certbot नहीं मिला"
  NF=/etc/nginx/conf.d/pump-radar.conf
  if [ ! -f $NF ]; then
    printf 'server {\n  listen 80;\n  server_name %s;\n  location / { proxy_pass http://127.0.0.1:%s; proxy_set_header Host $host; }\n}\n' "$NAME" $PORT > $NF
    if ! nginx -t 2>/tmp/nginx-radar.log || ! systemctl reload nginx; then rm -f $NF; systemctl reload nginx || true; cat /tmp/nginx-radar.log; stop "nginx ने नया address नहीं लिया, हटा दिया"; fi
  fi
  certbot --nginx -n --redirect -d "$NAME" --agree-tos --register-unsafely-without-email >/tmp/certbot-radar.log 2>&1 || { tail -5 /tmp/certbot-radar.log; stop "https certificate नहीं बना"; }
fi

echo "6/6  पहला scan (1-2 मिनट)"
ok=; for _ in $(seq 24); do sleep 5; if curl -fsS -m 5 http://127.0.0.1:$PORT/health >/dev/null 2>&1; then ok=1; break; fi; done
echo; curl -sS -m 5 http://127.0.0.1:$PORT/health || true; echo
[ -n "$ok" ] || { journalctl -u pump-radar -n 15 --no-pager; stop "radar चालू हुआ पर scan पूरा नहीं हुआ"; }
web=; for _ in $(seq 12); do if curl -fsS -m 8 "https://$NAME/health" >/dev/null 2>&1; then web=1; break; fi; sleep 5; done
for s in titan titan_pro titan-pro; do if systemctl cat $s >/dev/null 2>&1; then echo "$s: $(systemctl is-active $s || true)"; fi; done
echo; if [ -n "$web" ]; then echo "हो गया। Radar: https://$NAME/"; else echo "Radar server पर चल रहा है, पर https://$NAME/ अभी नहीं खुला। 2 मिनट बाद खोलकर देखें."; fi
}
main "$@"
