# 官方镜像没有 shell。只补入启动时读文件所需的命令，不把口令写入构建参数或容器配置。
FROM chrislusf/seaweedfs:4.58 AS launcher
FROM quay.io/lakekeeper/catalog:v0.15.3
COPY --from=launcher /lib/ld-musl-*.so.1 /lib/
COPY --from=launcher /bin/busybox /bin/busybox
ENTRYPOINT ["/bin/busybox", "sh", "-ec", "\
  db=postgres://op_lakekeeper:$(/bin/busybox cat /run/secrets/op_lakekeeper)@postgres:5432/lakekeeper; \
  export LAKEKEEPER__PG_DATABASE_URL_WRITE=$db LAKEKEEPER__PG_DATABASE_URL_READ=$db; \
  export LAKEKEEPER__PG_ENCRYPTION_KEY=$(/bin/busybox cat /run/secrets/lake-encryption); \
  exec /home/nonroot/lakekeeper $0"]
CMD ["serve"]
