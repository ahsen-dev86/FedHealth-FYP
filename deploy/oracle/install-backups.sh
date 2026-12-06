#!/usr/bin/env bash
# Daily FedHealth database backups on the Oracle server.
#
# Installs /usr/local/bin/fedhealth-backup and a systemd timer that runs it
# every day at 21:00 UTC (02:00 in Pakistan). Each run writes a pg_dump
# (custom format) to /var/backups/fedhealth/, keeps the newest 14, and points
# latest.dump at the newest. Files are readable by the "ubuntu" user so the
# laptop can pull them over SSH (tools/pull-server-backup.ps1): a copy that
# lives only on this server would be lost if Oracle reclaimed the VM.
#
#   sudo bash install-backups.sh          # install (re-run safe) and take one backup now
# Restore a dump on a fresh server: put it at /tmp/fedhealth.dump and run setup.sh.
set -euo pipefail
[[ $EUID -eq 0 ]] || { echo "run with sudo"; exit 1; }

install -d -m 750 -o root -g ubuntu /var/backups/fedhealth

cat > /usr/local/bin/fedhealth-backup <<'EOF'
#!/usr/bin/env bash
# Dump the fedhealth database; keep the newest 14 dumps.
set -euo pipefail
dir=/var/backups/fedhealth
name="fedhealth-$(date -u +%Y%m%d-%H%M).dump"
sudo -u postgres pg_dump -Fc fedhealth > "$dir/.$name.part"
pg_restore --list "$dir/.$name.part" > /dev/null      # refuse to keep an unreadable dump
mv "$dir/.$name.part" "$dir/$name"
chown root:ubuntu "$dir/$name"; chmod 640 "$dir/$name"
ln -sfn "$name" "$dir/latest.dump"
ls -1t "$dir"/fedhealth-*.dump | tail -n +15 | xargs -r rm -f
echo "backup $name ($(du -h "$dir/$name" | cut -f1)); kept $(ls -1 "$dir"/fedhealth-*.dump | wc -l)"
EOF
chmod 755 /usr/local/bin/fedhealth-backup

cat > /etc/systemd/system/fedhealth-backup.service <<'EOF'
[Unit]
Description=FedHealth database backup
After=postgresql.service

[Service]
Type=oneshot
ExecStart=/usr/local/bin/fedhealth-backup
EOF

cat > /etc/systemd/system/fedhealth-backup.timer <<'EOF'
[Unit]
Description=Daily FedHealth database backup

[Timer]
OnCalendar=*-*-* 21:00:00 UTC
Persistent=true

[Install]
WantedBy=timers.target
EOF

systemctl daemon-reload
systemctl enable --now fedhealth-backup.timer
systemctl start fedhealth-backup.service
journalctl -u fedhealth-backup.service -n 3 --no-pager -o cat | grep "^backup " || true
systemctl list-timers fedhealth-backup.timer --no-pager || true
