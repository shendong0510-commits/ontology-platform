#!/usr/bin/env bash
# 镜像的成员注册和启动探针都用内置 mysql 客户端，以 root 连接 FE。
set -euo pipefail
password=$(</run/secrets/doris-root)
(umask 077; printf '[client]\npassword=%s\n' "$password" > /root/.my.cnf)
if [[ "$DORIS_ROLE" == fe ]]; then
    hash=$(printf '%s' "$password" | openssl sha1 -binary | openssl sha1 -r | cut -d' ' -f1)
    export FE_CONFIG_EXTRA="${FE_CONFIG_EXTRA}
initial_root_password = *${hash^^}"
fi
unset password
exec /opt/doris-ci/entrypoint.sh
