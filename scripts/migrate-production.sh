#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

# Called by migrate.mjs after the snapshot has passed its read-only plan.
app_dir=$1
run_dir=$2
target_url=$3
owner_email=$4
remove_examples=$5
app_dir=$(realpath "$app_dir")
run_dir=$(realpath "$run_dir")
case "$run_dir/" in "$app_dir/.local/migrations/"*) ;; *) echo '迁移目录越界' >&2; exit 1;; esac
cd "$app_dir"
test -f "$run_dir/snapshot.json"
test -f "$run_dir/media.tar.gz"
test -f "$run_dir/migrate-content.cjs"
test ! -e "$run_dir/backup"
mkdir -m 700 "$run_dir/backup"
git rev-parse HEAD > "$run_dir/backup/commit.txt"
chmod 755 "$run_dir"
chmod 644 "$run_dir/snapshot.json" "$run_dir/media.tar.gz" "$run_dir/migrate-content.cjs"
backup_ready=0

recover() {
    trap - ERR INT TERM HUP
    echo '迁移未完成，恢复迁移前数据库并启动 Ghost。' >&2
    docker compose stop ghost || true
    if [ "$backup_ready" = 1 ]; then
        gzip -dc "$run_dir/backup/mysql.sql.gz" | docker compose exec -T db sh -ec \
            'MYSQL_PWD="$MYSQL_PASSWORD" exec mysql --user="$MYSQL_USER" "$MYSQL_DATABASE"' || {
                echo "自动恢复失败，请使用备份：$run_dir/backup/mysql.sql.gz" >&2
                exit 1
            }
    fi
    docker compose up -d --no-deps --wait --wait-timeout 120 ghost || true
    exit 1
}
trap recover ERR INT TERM HUP
docker compose stop --timeout 20 ghost
docker compose exec -T db sh -ec \
    'MYSQL_PWD="$MYSQL_PASSWORD" exec mysqldump --user="$MYSQL_USER" --single-transaction --no-tablespaces --set-gtid-purged=OFF "$MYSQL_DATABASE"' \
    | gzip > "$run_dir/backup/mysql.sql.gz"
gzip -t "$run_dir/backup/mysql.sql.gz"
backup_ready=1
docker compose run --rm --no-deps -T --entrypoint tar ghost \
    -czf - -C /var/lib/ghost/content images media files settings > "$run_dir/backup/content.tar.gz"
gzip -t "$run_dir/backup/content.tar.gz"

docker compose run --rm --no-deps -T --entrypoint node \
    --volume "$run_dir:/migration:ro" ghost /migration/migrate-content.cjs \
    apply /migration/snapshot.json "$target_url" "$owner_email" "$remove_examples" > "$run_dir/result.json"
docker compose up -d --no-deps --wait --wait-timeout 120 ghost
docker compose run --rm --no-deps -T --entrypoint node \
    --volume "$run_dir:/migration:ro" ghost /migration/migrate-content.cjs \
    verify /migration/snapshot.json "$target_url" "$owner_email" "$remove_examples" > "$run_dir/verification.json"
curl --fail --silent --show-error --max-time 20 "$target_url/ghost/" -o /dev/null
trap - ERR INT TERM HUP
cat "$run_dir/result.json"
printf '\n备份目录：%s/backup\n' "$run_dir"
