param(
  [string]$HostName = "192.168.3.89",
  [string]$User = "root",
  [string]$RemoteAppDir = "/mnt/sda1/groupguard/app",
  [string]$ContainerName = "groupguard-snowluma"
)

$ErrorActionPreference = "Stop"
if (
  $HostName -notmatch "^[A-Za-z0-9.-]+$" -or
  $User -notmatch "^[A-Za-z0-9._-]+$" -or
  $ContainerName -notmatch "^[A-Za-z0-9._-]+$" -or
  $RemoteAppDir -notmatch "^/[A-Za-z0-9._/-]+$" -or
  $RemoteAppDir -eq "/" -or
  $RemoteAppDir.Contains("..") -or
  -not $RemoteAppDir.StartsWith("/mnt/sda1/groupguard/", [StringComparison]::Ordinal)
) {
  throw "Unsafe SnowLuma backup target."
}

$stamp = "$(Get-Date -Format 'yyyyMMdd-HHmmss')-$([Guid]::NewGuid().ToString('N').Substring(0, 8))"
$archiveName = "backups/manual-$stamp.tgz"
$temporaryName = "backups/.manual-$stamp.tgz.tmp"
$target = "${User}@${HostName}"
$nodeScript = @'
const fs=require('node:fs');
const path=require('node:path');
const {DatabaseSync}=require('node:sqlite');
const source=path.resolve(process.argv[1]||'');
const target=path.resolve(process.argv[2]||'');
if(!source||!target||source===target||!fs.existsSync(source)||fs.existsSync(target))throw new Error('invalid_snapshot_paths');
const db=new DatabaseSync(source);
try{db.exec('PRAGMA busy_timeout=15000');db.exec("VACUUM INTO '"+target.replace(/'/g,"''")+"'");}finally{db.close();}
const verify=new DatabaseSync(target);
try{const row=verify.prepare('PRAGMA integrity_check').get();if(!row||!Object.values(row).some(value=>String(value).toLowerCase()==='ok'))throw new Error('snapshot_integrity_check_failed');}finally{verify.close();}
console.log('database_integrity_check=ok');
'@
$nodeScriptBase64 = [Convert]::ToBase64String([Text.UTF8Encoding]::new($false).GetBytes($nodeScript))
$script = @'
set -eu
app="$1"
archive_name="$2"
temporary_name="$3"
container="$4"
node_script_b64="$5"
case "$app" in
  /mnt/sda1/groupguard/*) ;;
  *) echo "unsafe remote app path" >&2; exit 20 ;;
esac
cd "$app"
test -d dist
command -v sha256sum >/dev/null
command -v tar >/dev/null
command -v docker >/dev/null
command -v realpath >/dev/null
command -v df >/dev/null
command -v stat >/dev/null
command -v du >/dev/null
command -v find >/dev/null
app_real="$(realpath "$app")"
container_running="$(docker inspect --format '{{.State.Running}}' "$container" 2>/dev/null || true)"
[ "$container_running" = "true" ] || { echo "GroupGuard container is not running; consistent online snapshot unavailable" >&2; exit 21; }
app_mount="$(docker inspect --format '{{range .Mounts}}{{if eq .Destination "/app"}}{{.Source}}{{end}}{{end}}' "$container")"
[ -n "$app_mount" ] && [ "$(realpath "$app_mount")" = "$app_real" ] || { echo "container /app mount does not match RemoteAppDir" >&2; exit 22; }
container_env="$(docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$container")"
data_dir="$(printf '%s\n' "$container_env" | sed -n 's/^GROUPGUARD_DATA_DIR=//p' | tail -n 1)"
backup_dir="$(printf '%s\n' "$container_env" | sed -n 's/^GROUPGUARD_BACKUP_DIR=//p' | tail -n 1)"
config_path="$(printf '%s\n' "$container_env" | sed -n 's/^GROUPGUARD_CONFIG_PATH=//p' | tail -n 1)"
dynamic_path="$(printf '%s\n' "$container_env" | sed -n 's/^DYNAMIC_COMMANDS_CONFIG_PATH=//p' | tail -n 1)"
[ -n "$data_dir" ] || data_dir="/app/data"
[ -n "$backup_dir" ] || backup_dir="/app/backups"
if [ -z "$config_path" ]; then
  if [ -f "$app/config/config.json" ]; then config_path="/app/config/config.json"; else config_path="/app/config.json"; fi
fi
[ -n "$dynamic_path" ] || dynamic_path="/app/config/dynamic-commands/commands.json"
for value in "$data_dir" "$backup_dir" "$config_path" "$dynamic_path"; do
  case "$value" in /app/*) ;; *) echo "configured data/config/backup paths must be under /app for this backup target" >&2; exit 23 ;; esac
done
data_rel="${data_dir#/app/}"
backup_rel="${backup_dir#/app/}"
config_rel="${config_path#/app/}"
dynamic_rel="${dynamic_path#/app/}"
for value in "$data_rel" "$backup_rel" "$config_rel" "$dynamic_rel"; do
  case "$value" in ""|*..*|/*) echo "unsafe configured path" >&2; exit 24 ;; esac
done
data_host="$app/$data_rel"
backup_host="$app/$backup_rel"
config_host="$app/$config_rel"
dynamic_host="$app/$dynamic_rel"
test -d "$data_host"
test ! -L "$data_host"
test -f "$config_host"
test ! -L "$config_host"
test ! -L "$app/dist"
if [ -e "$app/config" ] && [ -L "$app/config" ]; then echo "config directory must not be a symlink" >&2; exit 25; fi
mkdir -p "$backup_host"
test ! -L "$backup_host"
data_host_real="$(realpath "$data_host")"
backup_host_real="$(realpath "$backup_host")"
config_host_real="$(realpath "$config_host")"
case "$data_host_real" in "$app_real"/*) ;; *) echo "data directory resolves outside RemoteAppDir" >&2; exit 26 ;; esac
case "$backup_host_real" in "$app_real"/*) ;; *) echo "backup directory resolves outside RemoteAppDir" >&2; exit 27 ;; esac
case "$config_host_real" in "$app_real"/*) ;; *) echo "config file resolves outside RemoteAppDir" >&2; exit 28 ;; esac
if [ -f "$dynamic_host" ]; then
  test ! -L "$dynamic_host"
  dynamic_host_real="$(realpath "$dynamic_host")"
  case "$dynamic_host_real" in "$app_real"/*) ;; *) echo "dynamic config resolves outside RemoteAppDir" >&2; exit 29 ;; esac
fi
case "$backup_dir" in "$data_dir"|"$data_dir"/*) echo "backup directory must not be inside dataDir" >&2; exit 31 ;; esac
case "$data_dir" in "$backup_dir"|"$backup_dir"/*) echo "data directory must not be inside backupDir" >&2; exit 32 ;; esac
mount_destinations="$(docker inspect --format '{{range .Mounts}}{{println .Destination}}{{end}}' "$container")"
for destination in $mount_destinations; do
  case "$destination" in
    /app/*) echo "nested Docker mount at $destination; refusing an incomplete host archive" >&2; exit 27 ;;
  esac
done
if find "$data_host" "$app/dist" "$app/config" -type l -print -quit 2>/dev/null | grep -q .; then
  echo "symlink inside backup input; refusing an incomplete host archive" >&2
  exit 33
fi
db_bytes="$(stat -c %s "$data_host/groupguard.db")"
source_kb="$(du -sk "$app/config" "$app/dist" "$data_host" "$config_host" "$dynamic_host" 2>/dev/null | awk '{sum += $1} END {print sum + 0}')"
db_kb=$(( (db_bytes + 1023) / 1024 ))
available_kb="$(df -Pk "$backup_host" | awk 'NR==2 {print $4}')"
required_kb=$(( source_kb + db_kb + 65536 ))
[ "$available_kb" -ge "$required_kb" ] || { echo "insufficient free space for consistent database snapshot" >&2; exit 30; }
snapshot_name=".manual-${archive_name##*/}-db.sqlite"
snapshot_container="$backup_dir/$snapshot_name"
snapshot_host="$backup_host/$snapshot_name"
archive_host="$app/$archive_name"
temporary_host="$app/$temporary_name"
mkdir -p "$(dirname "$archive_host")"
umask 077
test ! -e "$archive_host"
rm -f -- "$temporary_host" "$snapshot_host"
cleanup() { rm -f -- "$temporary_host" "$snapshot_host" "$temporary_host.list"; }
trap cleanup EXIT
node_script="$(printf '%s' "$node_script_b64" | base64 -d)"
docker exec "$container" node -e "$node_script" "$data_dir/groupguard.db" "$snapshot_container"
test -s "$snapshot_host"
set -- -czf "$temporary_host" -C "$app"
if [ -d "$app/config" ]; then set -- "$@" config; fi
if [ -d "$app/dist" ]; then set -- "$@" dist; fi
if [ -f "$app/config.json" ]; then set -- "$@" config.json; fi
case "$config_rel" in config/*|config.json) ;; *) set -- "$@" "$config_rel" ;; esac
if [ -f "$dynamic_host" ]; then
  case "$dynamic_rel" in config/*|config.json) ;; "$config_rel") ;; *) set -- "$@" "$dynamic_rel" ;; esac
fi
if [ -f "$app/package.json" ]; then set -- "$@" package.json; fi
set -- "$@" -C "$data_host" --exclude='./groupguard.db' --exclude='./groupguard.db-wal' --exclude='./groupguard.db-shm' --transform="s|^\./|$data_rel/|" .
set -- "$@" -C "$backup_host" --transform="s|^$snapshot_name$|$data_rel/groupguard.db|" "$snapshot_name"
tar "$@"
tar -tzf "$temporary_host" > "$temporary_host.list"
grep -q "^$config_rel$" "$temporary_host.list"
grep -q "^$data_rel/groupguard.db$" "$temporary_host.list"
grep -q '^dist/' "$temporary_host.list"
if [ -f "$dynamic_host" ]; then grep -q "^$dynamic_rel$" "$temporary_host.list"; fi
if grep -q "^$data_rel/groupguard.db-wal$\|^$data_rel/groupguard.db-shm$" "$temporary_host.list"; then
  echo "archive unexpectedly contains live SQLite sidecars" >&2
  exit 29
fi
chmod 600 "$temporary_host"
mv -- "$temporary_host" "$archive_host"
rm -f -- "$snapshot_host" "$temporary_host.list"
trap - EXIT
sha256sum "$archive_host" | awk '{print "backup_sha256=" $1}'
printf 'backup_database_snapshot=vacuum_into_integrity_check_ok\n'
'@
$normalizedScript = $script.Replace([string][char]13 + [string][char]10, [string][char]10)
$scriptBase64 = [Convert]::ToBase64String([Text.UTF8Encoding]::new($false).GetBytes($normalizedScript))
$command = "printf '%s' '$scriptBase64' | base64 -d | sh -s -- '$RemoteAppDir' '$archiveName' '$temporaryName' '$ContainerName' '$nodeScriptBase64'"

Write-Host "Creating verified consistent remote backup: $RemoteAppDir/$archiveName"
& ssh $target $command
if ($LASTEXITCODE -ne 0) {
  throw "SnowLuma backup failed with exit code $LASTEXITCODE."
}
Write-Host "Backup complete: $RemoteAppDir/$archiveName (live SQLite copied through VACUUM INTO and integrity-checked; raw DB/WAL/SHM excluded)"
