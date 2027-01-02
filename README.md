# Pump Radar 15

`main` = Render page. `vultr` = same page + `server.js` (24-hour scan, call record at `/calls`).

Install on the server: `curl -fsSL https://raw.githubusercontent.com/MATAHILL/BINANCE-RADAR/vultr/deploy/install.sh | bash`
A push to `vultr` updates the server by itself within about 2 minutes. Public market data only: no API key, no orders.
Remove: `systemctl disable --now pump-radar pump-radar-update.timer`
