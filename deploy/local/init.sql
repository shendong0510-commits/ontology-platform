-- 由 PostgreSQL 首次初始化实例时执行。业务对象在各个数据库里独立迁移。
\set ON_ERROR_STOP on
\set migrator_password `cat /run/secrets/op_migrator`
\set service_password `cat /run/secrets/op_service`
\set doris_password `cat /run/secrets/op_doris`

BEGIN;
CREATE ROLE op_migrator LOGIN PASSWORD :'migrator_password';
CREATE ROLE op_service LOGIN PASSWORD :'service_password';
CREATE ROLE op_doris LOGIN PASSWORD :'doris_password';
ALTER DATABASE ontology OWNER TO op_migrator;
REVOKE ALL ON DATABASE ontology FROM PUBLIC;
GRANT CONNECT ON DATABASE ontology TO op_service, op_doris;
COMMIT;
