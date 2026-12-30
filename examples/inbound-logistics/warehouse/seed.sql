-- 只供隔离空环境单次装载，执行器为 Doris，lake 应指向 Iceberg 测试目录。
-- 请勿在已有数据的目录重放。任一语句失败时立即停止。
-- 数据全部为模拟，时间均按 Asia/Shanghai 解释。没有生产凭据或授权操作。
CREATE DATABASE lake.supply_chain_raw;
CREATE DATABASE lake.supply_chain;

-- APS / MES 要货批次源记录（10 行）
CREATE TABLE lake.supply_chain_raw.ods_call_off_line (
  `demand_id` STRING COMMENT '要货明细编号',
  `call_off_no` STRING COMMENT '要货单号',
  `call_off_line_no` STRING COMMENT '要货行号',
  `plant_id` STRING COMMENT '工厂编号',
  `material_code` STRING COMMENT '物料编码',
  `supply_point` STRING COMMENT '用料点',
  `demand_qty` DECIMAL(18,3) COMMENT '需求数量',
  `qty_unit` STRING COMMENT '计量单位',
  `required_by_time` DATETIME(6) COMMENT '要求可用时间',
  `demand_status` STRING COMMENT '要货状态',
  `sequence_list_no` STRING COMMENT '顺序清单号',
  `source_version` BIGINT COMMENT '源记录版本号',
  `is_deleted` BOOLEAN COMMENT '源端删除标记',
  `collected_at` DATETIME(6) COMMENT '抽取批次截止时间',
  `dt` DATE COMMENT '业务日期'
);
INSERT INTO lake.supply_chain_raw.ods_call_off_line
VALUES
  ('DEM-1220-1600', 'CALL-1220-08', '0010', 'BJ-PLANT-01', 'MAT-SEAT-09', '总装一线备料区', 200, '套', '2026-12-20 16:00:00', '部分到货', 'SEQ-1220-PM', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('DEM-1220-1610', 'CALL-1220-08', '0020', 'BJ-PLANT-01', 'MAT-BRK-02', '总装一线备料区', 30, '件', '2026-12-20 16:10:00', '部分到货', NULL, 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('DEM-1220-1630', 'CALL-1220-09', '0010', 'BJ-PLANT-01', 'MAT-DOOR-03', '总装二线备料区', 40, '件', '2026-12-20 16:30:00', '部分到货', NULL, 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('DEM-1220-1640', 'CALL-1220-10', '0010', 'BJ-PLANT-01', 'MAT-WIRE-06', '总装二线备料区', 50, '件', '2026-12-20 16:40:00', '已收货', NULL, 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('DEM-1220-1700', 'CALL-1220-11', '0010', 'BJ-PLANT-01', 'MAT-WIRE-06', '总装三线备料区', 36, '件', '2026-12-20 17:00:00', '已发运', NULL, 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('DEM-1220-1710', 'CALL-1220-12', '0010', 'BJ-PLANT-01', 'MAT-BRK-02', '总装二线备料区', 20, '件', '2026-12-20 17:10:00', '已发运', NULL, 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('DEM-1220-1800', 'CALL-1220-13', '0010', 'BJ-PLANT-01', 'MAT-DOOR-03', '总装三线备料区', 45, '件', '2026-12-20 18:00:00', '已下达', NULL, 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('DEM-TJ-1220-1600', 'CALL-1220-TJ-02', '0010', 'TJ-PLANT-02', 'MAT-SEAT-09', '天津总装一线备料区', 80, '套', '2026-12-20 16:00:00', '已齐套', 'SEQ-TJ-1220-PM', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('DEM-1220-1555', 'CALL-1220-14', '0010', 'BJ-PLANT-01', 'MAT-DOOR-03', '总装一线备料区', 45, '件', '2026-12-20 15:55:00', '部分到货', NULL, 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('DEM-1220-1600-02', 'CALL-1220-15', '0010', 'BJ-PLANT-01', 'MAT-DOOR-03', '总装二线备料区', 40, '件', '2026-12-20 16:00:00', '已下达', NULL, 2, FALSE, '2026-12-20 15:40:00', '2026-12-20');

-- TMS 承运商源记录（3 行）
CREATE TABLE lake.supply_chain_raw.ods_carrier (
  `carrier_id` STRING COMMENT '承运商编号',
  `carrier_name` STRING COMMENT '承运商名称',
  `dispatcher_phone` STRING COMMENT '调度电话',
  `source_version` BIGINT COMMENT '源记录版本号',
  `is_deleted` BOOLEAN COMMENT '源端删除标记',
  `collected_at` DATETIME(6) COMMENT '抽取批次截止时间',
  `dt` DATE COMMENT '业务日期'
);
INSERT INTO lake.supply_chain_raw.ods_carrier
VALUES
  ('CAR-HD-01', '园区承运商甲', '模拟调度分机 7301', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('CAR-CJ-02', '干线承运商乙', '模拟调度分机 7302', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('CAR-HB-03', '区域承运商丙', '模拟调度分机 7303', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20');

-- TMS / YMS 司机源记录（14 行）
CREATE TABLE lake.supply_chain_raw.ods_driver (
  `driver_id` STRING COMMENT '司机编号',
  `driver_name` STRING COMMENT '司机显示名',
  `carrier_id` STRING COMMENT '承运商编号',
  `entry_permit_status` STRING COMMENT '入厂资格状态',
  `source_version` BIGINT COMMENT '源记录版本号',
  `is_deleted` BOOLEAN COMMENT '源端删除标记',
  `collected_at` DATETIME(6) COMMENT '抽取批次截止时间',
  `dt` DATE COMMENT '业务日期'
);
INSERT INTO lake.supply_chain_raw.ods_driver
VALUES
  ('DRV-1040', '司机 1040', 'CAR-HD-01', '有效', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('DRV-1041', '司机 1041', 'CAR-HD-01', '有效', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('DRV-1042', '司机 1042', 'CAR-CJ-02', '有效', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('DRV-1043', '司机 1043', 'CAR-CJ-02', '有效', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('DRV-1044', '司机 1044', 'CAR-HD-01', '有效', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('DRV-1045', '司机 1045', 'CAR-HB-03', '有效', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('DRV-1046', '司机 1046', 'CAR-HB-03', '有效', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('DRV-1047', '司机 1047', 'CAR-HB-03', '有效', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('DRV-1048', '司机 1048', 'CAR-CJ-02', '有效', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('DRV-1049', '司机 1049', 'CAR-CJ-02', '有效', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('DRV-1050', '司机 1050', 'CAR-HD-01', '有效', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('DRV-1051', '司机 1051', 'CAR-HB-03', '有效', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('DRV-1052', '司机 1052', 'CAR-HB-03', '有效', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('DRV-1053', '司机 1053', 'CAR-HB-03', '待复核', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20');

-- YMS 实到人车及月台作业（8 行）
CREATE TABLE lake.supply_chain_raw.ods_gate_operation (
  `appointment_no` STRING COMMENT '预约单号',
  `actual_check_in_time` DATETIME(6) COMMENT '实际签到时间',
  `actual_driver_id` STRING COMMENT '实到司机编号',
  `actual_vehicle_id` STRING COMMENT '实到车辆编号',
  `dock_code` STRING COMMENT '月台号',
  `unload_start_time` DATETIME(6) COMMENT '卸货开始时间',
  `unload_end_time` DATETIME(6) COMMENT '卸货结束时间',
  `check_in_status` STRING COMMENT '进场状态',
  `source_version` BIGINT COMMENT '源记录版本号',
  `is_deleted` BOOLEAN COMMENT '源端删除标记',
  `collected_at` DATETIME(6) COMMENT '抽取批次截止时间',
  `dt` DATE COMMENT '业务日期'
);
INSERT INTO lake.supply_chain_raw.ods_gate_operation
VALUES
  ('YMS-1220-021', '2026-12-20 12:49:00', 'DRV-1040', 'VEH-88217', 'D01', '2026-12-20 12:55:00', '2026-12-20 13:15:00', '已完成', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('YMS-1220-022', '2026-12-20 14:12:00', 'DRV-1044', 'VEH-88221', 'D01', '2026-12-20 14:16:00', '2026-12-20 14:34:00', '已完成', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('YMS-1220-029', '2026-12-20 15:08:00', 'DRV-1041', 'VEH-88218', 'D01', '2026-12-20 15:25:00', NULL, '卸货中', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('YMS-1220-031', '2026-12-20 15:35:00', 'DRV-1043', 'VEH-88220', 'D03', NULL, NULL, '已签到排队', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('YMS-1220-023', '2026-12-20 14:22:00', 'DRV-1045', 'VEH-88222', 'D02', '2026-12-20 14:33:00', '2026-12-20 14:55:00', '验收中', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('YMS-1220-024', '2026-12-20 13:40:00', 'DRV-1048', 'VEH-88225', 'D03', '2026-12-20 13:45:00', '2026-12-20 14:03:00', '已完成', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('YMS-1220-025', '2026-12-20 15:24:00', 'DRV-1047', 'VEH-88229', 'D02', '2026-12-20 15:26:00', '2026-12-20 15:33:00', '已卸货', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('YMS-1220-028', '2026-12-20 13:35:00', 'DRV-1051', 'VEH-88228', 'T01', '2026-12-20 13:40:00', '2026-12-20 13:58:00', '已完成', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20');

-- WMS 按验收行记录合格、拒收和入账（9 行）
CREATE TABLE lake.supply_chain_raw.ods_goods_receipt_line (
  `receipt_id` STRING COMMENT '收货明细编号',
  `receipt_no` STRING COMMENT '收货单号',
  `receipt_line_no` STRING COMMENT '收货行号',
  `plant_id` STRING COMMENT '工厂编号',
  `asn_line_id` STRING COMMENT '装载明细编号',
  `demand_id` STRING COMMENT '要货明细编号',
  `qualified_qty` DECIMAL(18,3) COMMENT '合格实收数量',
  `rejected_qty` DECIMAL(18,3) COMMENT '拒收数量',
  `qty_unit` STRING COMMENT '计量单位',
  `occurred_at` DATETIME(6) COMMENT '验收完成时间',
  `posted_at` DATETIME(6) COMMENT '仓库入账时间',
  `posting_status` STRING COMMENT '入账状态',
  `source_version` BIGINT COMMENT '源记录版本号',
  `is_deleted` BOOLEAN COMMENT '源端删除标记',
  `collected_at` DATETIME(6) COMMENT '抽取批次截止时间',
  `dt` DATE COMMENT '业务日期'
);
INSERT INTO lake.supply_chain_raw.ods_goods_receipt_line
VALUES
  ('GR-1220-116', 'GRN-1220-037', '0010', 'BJ-PLANT-01', 'ASN-L-897', 'DEM-1220-1600', 60, 0, '套', '2026-12-20 13:25:00', '2026-12-20 13:30:00', '已入账', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('GR-1220-117', 'GRN-1220-038', '0010', 'BJ-PLANT-01', 'ASN-L-898', 'DEM-1220-1600', 40, 0, '套', '2026-12-20 14:40:00', '2026-12-20 14:43:00', '已入账', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('GR-1220-118', 'GRN-1220-038', '0020', 'BJ-PLANT-01', 'ASN-L-898', 'DEM-1220-1600', 20, 0, '套', '2026-12-20 14:48:00', '2026-12-20 14:52:00', '已入账', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('GR-1220-119', 'GRN-1220-039', '0010', 'BJ-PLANT-01', 'ASN-L-904', 'DEM-1220-1610', 18, 2, '件', '2026-12-20 15:12:00', '2026-12-20 15:22:00', '已入账', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('GR-1220-120', 'GRN-1220-040', '0010', 'BJ-PLANT-01', 'ASN-L-906', 'DEM-1220-1630', 10, 0, '件', '2026-12-20 14:09:00', '2026-12-20 14:12:00', '已入账', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('GR-1220-121', 'GRN-1220-040', '0020', 'BJ-PLANT-01', 'ASN-L-907', 'DEM-1220-1630', 15, 0, '件', '2026-12-20 14:11:00', '2026-12-20 14:15:00', '已入账', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('GR-1220-122', 'GRN-1220-041', '0010', 'BJ-PLANT-01', 'ASN-L-908', 'DEM-1220-1640', 50, 0, '件', '2026-12-20 15:36:00', '2026-12-20 15:39:00', '已入账', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('GR-1220-123', 'GRN-1220-042', '0010', 'TJ-PLANT-02', 'ASN-L-911', 'DEM-TJ-1220-1600', 80, 0, '套', '2026-12-20 14:10:00', '2026-12-20 14:11:00', '已入账', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('GR-1220-124', 'GRN-1220-040', '0030', 'BJ-PLANT-01', 'ASN-L-912', 'DEM-1220-1555', 10, 0, '件', '2026-12-20 14:12:00', '2026-12-20 14:16:00', '已入账', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20');

-- WMS 库存批次全量快照，数量按互斥状态拆分（9 行）
CREATE TABLE lake.supply_chain_raw.ods_inventory_lot_snapshot (
  `stock_id` STRING COMMENT '库存编号',
  `plant_id` STRING COMMENT '工厂编号',
  `material_code` STRING COMMENT '物料编码',
  `warehouse_id` STRING COMMENT '仓库编号',
  `warehouse_type` STRING COMMENT '仓别',
  `qty_unit` STRING COMMENT '计量单位',
  `snapshot_time` DATETIME(6) COMMENT '库存快照时间',
  `lot_no` STRING COMMENT '库存批次号',
  `on_hand_qty` DECIMAL(18,3) COMMENT '账面数量',
  `reserved_qty` DECIMAL(18,3) COMMENT '已占用数量',
  `frozen_qty` DECIMAL(18,3) COMMENT '冻结数量',
  `pending_qty` DECIMAL(18,3) COMMENT '待检数量',
  `source_version` BIGINT COMMENT '源记录版本号',
  `is_deleted` BOOLEAN COMMENT '源端删除标记',
  `collected_at` DATETIME(6) COMMENT '抽取批次截止时间',
  `dt` DATE COMMENT '业务日期'
);
INSERT INTO lake.supply_chain_raw.ods_inventory_lot_snapshot
VALUES
  ('STK-BJ1-SEAT09-V01', 'BJ-PLANT-01', 'MAT-SEAT-09', 'V01', '周边 VMI 仓', '套', '2026-12-20 15:00:00', 'L01', 50, 10, 0, 0, 2, FALSE, '2026-12-20 15:30:00', '2026-12-20'),
  ('STK-BJ1-SEAT09-V01', 'BJ-PLANT-01', 'MAT-SEAT-09', 'V01', '周边 VMI 仓', '套', '2026-12-20 15:30:00', 'L01', 20, 3, 2, 0, 2, FALSE, '2026-12-20 15:30:00', '2026-12-20'),
  ('STK-BJ1-SEAT09-V01', 'BJ-PLANT-01', 'MAT-SEAT-09', 'V01', '周边 VMI 仓', '套', '2026-12-20 15:30:00', 'L02', 12, 0, 0, 2, 2, FALSE, '2026-12-20 15:30:00', '2026-12-20'),
  ('STK-BJ1-SEAT09-S01', 'BJ-PLANT-01', 'MAT-SEAT-09', 'S01', '线边仓', '套', '2026-12-20 15:30:00', 'LS1', 120, 120, 0, 0, 2, FALSE, '2026-12-20 15:30:00', '2026-12-20'),
  ('STK-BJ1-SEAT09-W01', 'BJ-PLANT-01', 'MAT-SEAT-09', 'W01', '厂内主仓', '套', '2026-12-20 15:30:00', 'L03', 15, 5, 0, 10, 2, FALSE, '2026-12-20 15:30:00', '2026-12-20'),
  ('STK-TJ2-SEAT09-V01', 'TJ-PLANT-02', 'MAT-SEAT-09', 'V01', '周边 VMI 仓', '套', '2026-12-20 15:30:00', 'LT1', 100, 10, 0, 0, 2, FALSE, '2026-12-20 15:30:00', '2026-12-20'),
  ('STK-BJ1-BRK02-W01', 'BJ-PLANT-01', 'MAT-BRK-02', 'W01', '厂内主仓', '件', '2026-12-20 15:30:00', 'L04', 30, 20, 0, 2, 2, FALSE, '2026-12-20 15:30:00', '2026-12-20'),
  ('STK-BJ1-DOOR03-W01', 'BJ-PLANT-01', 'MAT-DOOR-03', 'W01', '厂内主仓', '件', '2026-12-20 15:30:00', 'L05', 80, 20, 2, 0, 2, FALSE, '2026-12-20 15:30:00', '2026-12-20'),
  ('STK-BJ1-WIRE06-W01', 'BJ-PLANT-01', 'MAT-WIRE-06', 'W01', '厂内主仓', '件', '2026-12-20 15:30:00', 'L06', 45, 25, 0, 0, 2, FALSE, '2026-12-20 15:30:00', '2026-12-20');

-- PLM / ERP 物料源记录（4 行）
CREATE TABLE lake.supply_chain_raw.ods_material (
  `material_code` STRING COMMENT '物料编码',
  `material_name` STRING COMMENT '物料名称',
  `supply_mode` STRING COMMENT '供货模式',
  `base_unit` STRING COMMENT '基本计量单位',
  `is_key_part` BOOLEAN COMMENT '是否停线关键件',
  `source_version` BIGINT COMMENT '源记录版本号',
  `is_deleted` BOOLEAN COMMENT '源端删除标记',
  `collected_at` DATETIME(6) COMMENT '抽取批次截止时间',
  `dt` DATE COMMENT '业务日期'
);
INSERT INTO lake.supply_chain_raw.ods_material
VALUES
  ('MAT-SEAT-09', '主驾座椅总成', 'JIS', '套', TRUE, 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('MAT-BRK-02', '制动钳总成', 'JIT', '件', TRUE, 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('MAT-DOOR-03', '前门内饰板', 'JIT', '件', FALSE, 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('MAT-WIRE-06', '仪表线束', 'JIT', '件', TRUE, 2, FALSE, '2026-12-20 15:40:00', '2026-12-20');

-- ERP / MDM 工厂源记录（2 行）
CREATE TABLE lake.supply_chain_raw.ods_plant (
  `plant_id` STRING COMMENT '工厂编号',
  `plant_name` STRING COMMENT '工厂名称',
  `source_version` BIGINT COMMENT '源记录版本号',
  `is_deleted` BOOLEAN COMMENT '源端删除标记',
  `collected_at` DATETIME(6) COMMENT '抽取批次截止时间',
  `dt` DATE COMMENT '业务日期'
);
INSERT INTO lake.supply_chain_raw.ods_plant
VALUES
  ('BJ-PLANT-01', '北京一期整车厂', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('TJ-PLANT-02', '天津二期整车厂', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20');

-- SRM / TMS 发货装载明细源记录（14 行）
CREATE TABLE lake.supply_chain_raw.ods_shipment_load_line (
  `asn_line_id` STRING COMMENT '装载明细编号',
  `asn_no` STRING COMMENT '发货通知单号',
  `asn_line_no` STRING COMMENT '发货通知行号',
  `plant_id` STRING COMMENT '收货工厂编号',
  `trip_id` STRING COMMENT '车次编号',
  `demand_id` STRING COMMENT '要货明细编号',
  `supplier_id` STRING COMMENT '供应商编号',
  `material_code` STRING COMMENT '物料编码',
  `shipped_qty` DECIMAL(18,3) COMMENT '实发数量',
  `qty_unit` STRING COMMENT '计量单位',
  `line_status` STRING COMMENT '装载状态',
  `sequence_check_status` STRING COMMENT '顺序核验结果',
  `source_version` BIGINT COMMENT '源记录版本号',
  `is_deleted` BOOLEAN COMMENT '源端删除标记',
  `collected_at` DATETIME(6) COMMENT '抽取批次截止时间',
  `dt` DATE COMMENT '业务日期'
);
INSERT INTO lake.supply_chain_raw.ods_shipment_load_line
VALUES
  ('ASN-L-897', 'ASN-1220-05', '0010', 'BJ-PLANT-01', 'TRIP-1220-P1', 'DEM-1220-1600', 'SUP-YF-01', 'MAT-SEAT-09', 60, '套', '已签收', '已核对', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('ASN-L-898', 'ASN-1220-06', '0010', 'BJ-PLANT-01', 'TRIP-1220-P2', 'DEM-1220-1600', 'SUP-YF-01', 'MAT-SEAT-09', 60, '套', '已签收', '已核对', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('ASN-L-901', 'ASN-1220-08', '0010', 'BJ-PLANT-01', 'TRIP-1220-A1', 'DEM-1220-1600', 'SUP-YF-01', 'MAT-SEAT-09', 20, '套', '卸货中', '已核对', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('ASN-L-902', 'ASN-1220-09', '0010', 'BJ-PLANT-01', 'TRIP-1220-A2', 'DEM-1220-1600', 'SUP-YF-01', 'MAT-SEAT-09', 35, '套', '已发在途', '待核验', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('ASN-L-903', 'ASN-1220-10', '0010', 'BJ-PLANT-01', 'TRIP-1220-A3', 'DEM-1220-1600', 'SUP-YF-01', 'MAT-SEAT-09', 25, '套', '已到待卸', '待核验', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('ASN-L-904', 'ASN-1220-11', '0010', 'BJ-PLANT-01', 'TRIP-1220-B1', 'DEM-1220-1610', 'SUP-HZ-02', 'MAT-BRK-02', 30, '件', '部分验收', '不适用', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('ASN-L-905', 'ASN-1220-12', '0010', 'BJ-PLANT-01', 'TRIP-1220-A2', 'DEM-1220-1630', 'SUP-JD-03', 'MAT-DOOR-03', 15, '件', '已发在途', '不适用', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('ASN-L-906', 'ASN-1220-13', '0010', 'BJ-PLANT-01', 'TRIP-1220-B2', 'DEM-1220-1630', 'SUP-JD-03', 'MAT-DOOR-03', 10, '件', '已签收', '不适用', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('ASN-L-907', 'ASN-1220-13', '0020', 'BJ-PLANT-01', 'TRIP-1220-B2', 'DEM-1220-1630', 'SUP-JD-03', 'MAT-DOOR-03', 15, '件', '已签收', '不适用', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('ASN-L-908', 'ASN-1220-14', '0010', 'BJ-PLANT-01', 'TRIP-1220-C1', 'DEM-1220-1640', 'SUP-DQ-04', 'MAT-WIRE-06', 50, '件', '已签收', '不适用', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('ASN-L-909', 'ASN-1220-15', '0010', 'BJ-PLANT-01', 'TRIP-1220-C2', 'DEM-1220-1700', 'SUP-DQ-04', 'MAT-WIRE-06', 36, '件', '已发在途', '不适用', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('ASN-L-910', 'ASN-1220-16', '0010', 'BJ-PLANT-01', 'TRIP-1220-C3', 'DEM-1220-1710', 'SUP-HZ-02', 'MAT-BRK-02', 20, '件', '已发在途', '不适用', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('ASN-L-911', 'ASN-1220-TJ-01', '0010', 'TJ-PLANT-02', 'TRIP-1220-T1', 'DEM-TJ-1220-1600', 'SUP-YF-01', 'MAT-SEAT-09', 80, '套', '已签收', '已核对', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('ASN-L-912', 'ASN-1220-13', '0030', 'BJ-PLANT-01', 'TRIP-1220-B2', 'DEM-1220-1555', 'SUP-JD-03', 'MAT-DOOR-03', 10, '件', '已签收', '不适用', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20');

-- SRM 供应商源记录（4 行）
CREATE TABLE lake.supply_chain_raw.ods_supplier (
  `supplier_id` STRING COMMENT '供应商编号',
  `supplier_name` STRING COMMENT '供应商名称',
  `city` STRING COMMENT '所在城市',
  `has_vmi` BOOLEAN COMMENT '是否设有 VMI 仓',
  `source_version` BIGINT COMMENT '源记录版本号',
  `is_deleted` BOOLEAN COMMENT '源端删除标记',
  `collected_at` DATETIME(6) COMMENT '抽取批次截止时间',
  `dt` DATE COMMENT '业务日期'
);
INSERT INTO lake.supply_chain_raw.ods_supplier
VALUES
  ('SUP-YF-01', '座椅供应商甲', '北京', TRUE, 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('SUP-HZ-02', '制动系统供应商乙', '廊坊', FALSE, 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('SUP-JD-03', '内饰供应商丙', '天津', TRUE, 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('SUP-DQ-04', '电气供应商丁', '保定', FALSE, 2, FALSE, '2026-12-20 15:40:00', '2026-12-20');

-- LES 按收货明细确认用料点交接（8 行）
CREATE TABLE lake.supply_chain_raw.ods_supply_point_handover (
  `receipt_id` STRING COMMENT '收货明细编号',
  `available_at` DATETIME(6) COMMENT '用料点可用时间',
  `source_version` BIGINT COMMENT '源记录版本号',
  `is_deleted` BOOLEAN COMMENT '源端删除标记',
  `collected_at` DATETIME(6) COMMENT '抽取批次截止时间',
  `dt` DATE COMMENT '业务日期'
);
INSERT INTO lake.supply_chain_raw.ods_supply_point_handover
VALUES
  ('GR-1220-116', '2026-12-20 13:50:00', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('GR-1220-117', '2026-12-20 14:58:00', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('GR-1220-118', '2026-12-20 15:05:00', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('GR-1220-119', '2026-12-20 15:36:00', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('GR-1220-120', '2026-12-20 14:28:00', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('GR-1220-121', '2026-12-20 14:30:00', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('GR-1220-123', '2026-12-20 14:35:00', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('GR-1220-124', '2026-12-20 14:31:00', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20');

-- TMS 运输车次源记录（12 行）
CREATE TABLE lake.supply_chain_raw.ods_transport_trip (
  `trip_id` STRING COMMENT '车次编号',
  `trip_no` STRING COMMENT '车次单号',
  `plant_id` STRING COMMENT '收货工厂编号',
  `carrier_id` STRING COMMENT '承运商编号',
  `driver_id` STRING COMMENT '计划司机编号',
  `vehicle_id` STRING COMMENT '计划车辆编号',
  `planned_depart_time` DATETIME(6) COMMENT '计划发车时间',
  `actual_depart_time` DATETIME(6) COMMENT '实际发车时间',
  `planned_arrival_time` DATETIME(6) COMMENT '计划到厂时间',
  `current_eta` DATETIME(6) COMMENT '最新预计到厂时间',
  `trip_status` STRING COMMENT '车次状态',
  `source_version` BIGINT COMMENT '源记录版本号',
  `is_deleted` BOOLEAN COMMENT '源端删除标记',
  `collected_at` DATETIME(6) COMMENT '抽取批次截止时间',
  `dt` DATE COMMENT '业务日期'
);
INSERT INTO lake.supply_chain_raw.ods_transport_trip
VALUES
  ('TRIP-1220-P1', '送货车次 1220-P1', 'BJ-PLANT-01', 'CAR-HD-01', 'DRV-1040', 'VEH-88217', '2026-12-20 10:00:00', '2026-12-20 10:05:00', '2026-12-20 12:50:00', '2026-12-20 12:48:00', '已完成', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('TRIP-1220-P2', '送货车次 1220-P2', 'BJ-PLANT-01', 'CAR-HD-01', 'DRV-1044', 'VEH-88221', '2026-12-20 11:20:00', '2026-12-20 11:20:00', '2026-12-20 14:15:00', '2026-12-20 14:12:00', '已完成', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('TRIP-1220-A1', '送货车次 1220-A1', 'BJ-PLANT-01', 'CAR-HD-01', 'DRV-1041', 'VEH-88218', '2026-12-20 12:15:00', '2026-12-20 12:18:00', '2026-12-20 15:10:00', '2026-12-20 15:08:00', '卸货中', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('TRIP-1220-A2', '送货车次 1220-A2', 'BJ-PLANT-01', 'CAR-CJ-02', 'DRV-1042', 'VEH-88219', '2026-12-20 12:50:00', '2026-12-20 12:55:00', '2026-12-20 15:50:00', '2026-12-20 16:40:00', '在途', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('TRIP-1220-A3', '送货车次 1220-A3', 'BJ-PLANT-01', 'CAR-CJ-02', 'DRV-1043', 'VEH-88220', '2026-12-20 13:10:00', '2026-12-20 13:12:00', '2026-12-20 15:35:00', '2026-12-20 15:35:00', '已签到排队', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('TRIP-1220-B1', '送货车次 1220-B1', 'BJ-PLANT-01', 'CAR-HB-03', 'DRV-1045', 'VEH-88222', '2026-12-20 11:45:00', '2026-12-20 11:49:00', '2026-12-20 14:15:00', '2026-12-20 14:21:00', '验收中', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('TRIP-1220-B2', '送货车次 1220-B2', 'BJ-PLANT-01', 'CAR-CJ-02', 'DRV-1048', 'VEH-88225', '2026-12-20 11:30:00', '2026-12-20 11:36:00', '2026-12-20 13:40:00', '2026-12-20 13:36:00', '已完成', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('TRIP-1220-C1', '送货车次 1220-C1', 'BJ-PLANT-01', 'CAR-HB-03', 'DRV-1046', 'VEH-88223', '2026-12-20 12:00:00', '2026-12-20 12:10:00', '2026-12-20 15:00:00', '2026-12-20 15:24:00', '已卸货', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('TRIP-1220-C2', '送货车次 1220-C2', 'BJ-PLANT-01', 'CAR-CJ-02', 'DRV-1049', 'VEH-88226', '2026-12-20 12:10:00', '2026-12-20 12:25:00', '2026-12-20 15:15:00', '2026-12-20 15:55:00', '在途', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('TRIP-1220-C3', '送货车次 1220-C3', 'BJ-PLANT-01', 'CAR-HD-01', 'DRV-1050', 'VEH-88227', '2026-12-20 12:55:00', '2026-12-20 13:05:00', '2026-12-20 16:00:00', NULL, '在途', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('TRIP-1220-T1', '送货车次 1220-T1', 'TJ-PLANT-02', 'CAR-HB-03', 'DRV-1051', 'VEH-88228', '2026-12-20 10:15:00', '2026-12-20 10:18:00', '2026-12-20 13:35:00', '2026-12-20 13:35:00', '已完成', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('TRIP-1220-A2', '送货车次 1220-A2', 'BJ-PLANT-01', 'CAR-CJ-02', 'DRV-1042', 'VEH-88219', '2026-12-20 12:50:00', '2026-12-20 12:55:00', '2026-12-20 15:50:00', '2026-12-20 15:55:00', '在途', 1, FALSE, '2026-12-20 15:00:00', '2026-12-20');

-- TMS / YMS 车辆源记录（14 行）
CREATE TABLE lake.supply_chain_raw.ods_vehicle (
  `vehicle_id` STRING COMMENT '车辆编号',
  `plate_no` STRING COMMENT '车牌号',
  `carrier_id` STRING COMMENT '承运商编号',
  `gate_auth_status` STRING COMMENT '门禁备案状态',
  `source_version` BIGINT COMMENT '源记录版本号',
  `is_deleted` BOOLEAN COMMENT '源端删除标记',
  `collected_at` DATETIME(6) COMMENT '抽取批次截止时间',
  `dt` DATE COMMENT '业务日期'
);
INSERT INTO lake.supply_chain_raw.ods_vehicle
VALUES
  ('VEH-88217', '示例车牌 88217', 'CAR-HD-01', '已备案', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('VEH-88218', '示例车牌 88218', 'CAR-HD-01', '已备案', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('VEH-88219', '示例车牌 88219', 'CAR-CJ-02', '已备案', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('VEH-88220', '示例车牌 88220', 'CAR-CJ-02', '已备案', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('VEH-88221', '示例车牌 88221', 'CAR-HD-01', '已备案', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('VEH-88222', '示例车牌 88222', 'CAR-HB-03', '已备案', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('VEH-88223', '示例车牌 88223', 'CAR-HB-03', '已备案', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('VEH-88224', '示例车牌 88224', 'CAR-HB-03', '已备案', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('VEH-88225', '示例车牌 88225', 'CAR-CJ-02', '已备案', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('VEH-88226', '示例车牌 88226', 'CAR-CJ-02', '已备案', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('VEH-88227', '示例车牌 88227', 'CAR-HD-01', '已备案', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('VEH-88228', '示例车牌 88228', 'CAR-HB-03', '已备案', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('VEH-88229', '示例车牌 88229', 'CAR-HB-03', '已备案', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('VEH-88230', '示例车牌 88230', 'CAR-HB-03', '待复核', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20');

-- YMS 到厂预约和时间窗（11 行）
CREATE TABLE lake.supply_chain_raw.ods_yard_appointment (
  `check_in_id` STRING COMMENT '进场作业编号',
  `appointment_no` STRING COMMENT '预约单号',
  `plant_id` STRING COMMENT '工厂编号',
  `trip_id` STRING COMMENT '车次编号',
  `appointment_start` DATETIME(6) COMMENT '预约开始时间',
  `appointment_end` DATETIME(6) COMMENT '预约结束时间',
  `source_version` BIGINT COMMENT '源记录版本号',
  `is_deleted` BOOLEAN COMMENT '源端删除标记',
  `collected_at` DATETIME(6) COMMENT '抽取批次截止时间',
  `dt` DATE COMMENT '业务日期'
);
INSERT INTO lake.supply_chain_raw.ods_yard_appointment
VALUES
  ('CHK-1220-21', 'YMS-1220-021', 'BJ-PLANT-01', 'TRIP-1220-P1', '2026-12-20 12:40:00', '2026-12-20 13:00:00', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('CHK-1220-22', 'YMS-1220-022', 'BJ-PLANT-01', 'TRIP-1220-P2', '2026-12-20 14:00:00', '2026-12-20 14:20:00', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('CHK-1220-29', 'YMS-1220-029', 'BJ-PLANT-01', 'TRIP-1220-A1', '2026-12-20 15:00:00', '2026-12-20 15:15:00', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('CHK-1220-30', 'YMS-1220-030', 'BJ-PLANT-01', 'TRIP-1220-A2', '2026-12-20 15:40:00', '2026-12-20 16:00:00', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('CHK-1220-31', 'YMS-1220-031', 'BJ-PLANT-01', 'TRIP-1220-A3', '2026-12-20 15:30:00', '2026-12-20 15:45:00', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('CHK-1220-23', 'YMS-1220-023', 'BJ-PLANT-01', 'TRIP-1220-B1', '2026-12-20 14:00:00', '2026-12-20 14:20:00', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('CHK-1220-24', 'YMS-1220-024', 'BJ-PLANT-01', 'TRIP-1220-B2', '2026-12-20 13:20:00', '2026-12-20 13:40:00', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('CHK-1220-25', 'YMS-1220-025', 'BJ-PLANT-01', 'TRIP-1220-C1', '2026-12-20 14:50:00', '2026-12-20 15:10:00', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('CHK-1220-26', 'YMS-1220-026', 'BJ-PLANT-01', 'TRIP-1220-C2', '2026-12-20 15:05:00', '2026-12-20 15:20:00', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('CHK-1220-27', 'YMS-1220-027', 'BJ-PLANT-01', 'TRIP-1220-C3', '2026-12-20 15:50:00', '2026-12-20 16:10:00', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20'),
  ('CHK-1220-28', 'YMS-1220-028', 'TJ-PLANT-02', 'TRIP-1220-T1', '2026-12-20 13:20:00', '2026-12-20 13:40:00', 2, FALSE, '2026-12-20 15:40:00', '2026-12-20');

-- 一条记录代表一家承运企业，用承运商编号区分。（3 行）
CREATE TABLE lake.supply_chain.dim_carrier (
  `carrier_id` STRING COMMENT '承运商编号',
  `carrier_name` STRING COMMENT '承运商名称',
  `dispatcher_phone` STRING COMMENT '调度电话',
  `data_as_of` DATETIME(6) COMMENT '本批数据覆盖至北京时间',
  `dt` DATE COMMENT '业务日期'
);
INSERT INTO lake.supply_chain.dim_carrier
SELECT `carrier_id`, `carrier_name`, `dispatcher_phone`, collected_at, dt
FROM (
  SELECT * FROM (
    SELECT s.*, ROW_NUMBER() OVER (PARTITION BY carrier_id ORDER BY source_version DESC, collected_at DESC) AS ver_rank
    FROM lake.supply_chain_raw.ods_carrier s WHERE dt = '2026-12-20' AND collected_at <= '2026-12-20 15:40:00'
  ) ranked WHERE ver_rank=1 AND is_deleted=FALSE
) src_latest;

-- 一条记录代表一名备案司机，用司机编号区分。（14 行）
CREATE TABLE lake.supply_chain.dim_driver (
  `driver_id` STRING COMMENT '司机编号',
  `driver_name` STRING COMMENT '司机显示名',
  `carrier_id` STRING COMMENT '承运商编号',
  `entry_permit_status` STRING COMMENT '入厂资格状态',
  `data_as_of` DATETIME(6) COMMENT '本批数据覆盖至北京时间',
  `dt` DATE COMMENT '业务日期'
);
INSERT INTO lake.supply_chain.dim_driver
SELECT `driver_id`, `driver_name`, `carrier_id`, `entry_permit_status`, collected_at, dt
FROM (
  SELECT * FROM (
    SELECT s.*, ROW_NUMBER() OVER (PARTITION BY driver_id ORDER BY source_version DESC, collected_at DESC) AS ver_rank
    FROM lake.supply_chain_raw.ods_driver s WHERE dt = '2026-12-20' AND collected_at <= '2026-12-20 15:40:00'
  ) ranked WHERE ver_rank=1 AND is_deleted=FALSE
) src_latest;

-- 一条记录代表一个可独立识别的物料品种，用物料编码区分。（4 行）
CREATE TABLE lake.supply_chain.dim_material (
  `material_code` STRING COMMENT '物料编码',
  `material_name` STRING COMMENT '物料名称',
  `supply_mode` STRING COMMENT '供货模式',
  `base_unit` STRING COMMENT '基本计量单位',
  `is_key_part` BOOLEAN COMMENT '是否停线关键件',
  `data_as_of` DATETIME(6) COMMENT '本批数据覆盖至北京时间',
  `dt` DATE COMMENT '业务日期'
);
INSERT INTO lake.supply_chain.dim_material
SELECT `material_code`, `material_name`, `supply_mode`, `base_unit`, `is_key_part`, collected_at, dt
FROM (
  SELECT * FROM (
    SELECT s.*, ROW_NUMBER() OVER (PARTITION BY material_code ORDER BY source_version DESC, collected_at DESC) AS ver_rank
    FROM lake.supply_chain_raw.ods_material s WHERE dt = '2026-12-20' AND collected_at <= '2026-12-20 15:40:00'
  ) ranked WHERE ver_rank=1 AND is_deleted=FALSE
) src_latest;

-- 一条记录代表一座实际制造基地，用工厂编号区分。（2 行）
CREATE TABLE lake.supply_chain.dim_plant (
  `plant_id` STRING COMMENT '工厂编号',
  `plant_name` STRING COMMENT '工厂名称',
  `data_as_of` DATETIME(6) COMMENT '本批数据覆盖至北京时间',
  `dt` DATE COMMENT '业务日期'
);
INSERT INTO lake.supply_chain.dim_plant
SELECT `plant_id`, `plant_name`, collected_at, dt
FROM (
  SELECT * FROM (
    SELECT s.*, ROW_NUMBER() OVER (PARTITION BY plant_id ORDER BY source_version DESC, collected_at DESC) AS ver_rank
    FROM lake.supply_chain_raw.ods_plant s WHERE dt = '2026-12-20' AND collected_at <= '2026-12-20 15:40:00'
  ) ranked WHERE ver_rank=1 AND is_deleted=FALSE
) src_latest;

-- 一条记录代表一家已备案的供应商，用供应商编号区分。（4 行）
CREATE TABLE lake.supply_chain.dim_supplier (
  `supplier_id` STRING COMMENT '供应商编号',
  `supplier_name` STRING COMMENT '供应商名称',
  `city` STRING COMMENT '所在城市',
  `has_vmi` BOOLEAN COMMENT '是否设有 VMI 仓',
  `data_as_of` DATETIME(6) COMMENT '本批数据覆盖至北京时间',
  `dt` DATE COMMENT '业务日期'
);
INSERT INTO lake.supply_chain.dim_supplier
SELECT `supplier_id`, `supplier_name`, `city`, `has_vmi`, collected_at, dt
FROM (
  SELECT * FROM (
    SELECT s.*, ROW_NUMBER() OVER (PARTITION BY supplier_id ORDER BY source_version DESC, collected_at DESC) AS ver_rank
    FROM lake.supply_chain_raw.ods_supplier s WHERE dt = '2026-12-20' AND collected_at <= '2026-12-20 15:40:00'
  ) ranked WHERE ver_rank=1 AND is_deleted=FALSE
) src_latest;

-- 一条记录代表一辆备案货车，用车辆编号区分。（14 行）
CREATE TABLE lake.supply_chain.dim_vehicle (
  `vehicle_id` STRING COMMENT '车辆编号',
  `plate_no` STRING COMMENT '车牌号',
  `carrier_id` STRING COMMENT '承运商编号',
  `gate_auth_status` STRING COMMENT '门禁备案状态',
  `data_as_of` DATETIME(6) COMMENT '本批数据覆盖至北京时间',
  `dt` DATE COMMENT '业务日期'
);
INSERT INTO lake.supply_chain.dim_vehicle
SELECT `vehicle_id`, `plate_no`, `carrier_id`, `gate_auth_status`, collected_at, dt
FROM (
  SELECT * FROM (
    SELECT s.*, ROW_NUMBER() OVER (PARTITION BY vehicle_id ORDER BY source_version DESC, collected_at DESC) AS ver_rank
    FROM lake.supply_chain_raw.ods_vehicle s WHERE dt = '2026-12-20' AND collected_at <= '2026-12-20 15:40:00'
  ) ranked WHERE ver_rank=1 AND is_deleted=FALSE
) src_latest;

-- 一条记录代表对一条装载明细的一次验收结果，用收货明细编号区分。（9 行）
CREATE TABLE lake.supply_chain.dwd_goods_receipt_line (
  `receipt_id` STRING COMMENT '收货明细编号',
  `receipt_no` STRING COMMENT '收货单号',
  `receipt_line_no` STRING COMMENT '收货行号',
  `plant_id` STRING COMMENT '工厂编号',
  `asn_line_id` STRING COMMENT '装载明细编号',
  `demand_id` STRING COMMENT '要货明细编号',
  `qualified_qty` DECIMAL(18,3) COMMENT '合格实收数量',
  `rejected_qty` DECIMAL(18,3) COMMENT '拒收数量',
  `qty_unit` STRING COMMENT '计量单位',
  `occurred_at` DATETIME(6) COMMENT '验收完成时间',
  `posted_at` DATETIME(6) COMMENT '仓库入账时间',
  `posting_status` STRING COMMENT '入账状态',
  `available_at` DATETIME(6) COMMENT '用料点可用时间',
  `data_as_of` DATETIME(6) COMMENT '本批数据覆盖至北京时间',
  `dt` DATE COMMENT '业务日期'
);
INSERT INTO lake.supply_chain.dwd_goods_receipt_line
SELECT r.`receipt_id`, r.`receipt_no`, r.`receipt_line_no`, r.`plant_id`, r.`asn_line_id`, r.`demand_id`, r.`qualified_qty`, r.`rejected_qty`, r.`qty_unit`, r.`occurred_at`, r.`posted_at`, r.`posting_status`, h.available_at, r.collected_at, r.dt
FROM (
  SELECT * FROM (
    SELECT s.*, ROW_NUMBER() OVER (PARTITION BY receipt_id ORDER BY source_version DESC, collected_at DESC) AS ver_rank
    FROM lake.supply_chain_raw.ods_goods_receipt_line s WHERE dt = '2026-12-20' AND collected_at <= '2026-12-20 15:40:00'
  ) ranked WHERE ver_rank=1 AND is_deleted=FALSE
) r
LEFT JOIN (
  SELECT * FROM (
    SELECT s.*, ROW_NUMBER() OVER (PARTITION BY receipt_id ORDER BY source_version DESC, collected_at DESC) AS ver_rank
    FROM lake.supply_chain_raw.ods_supply_point_handover s WHERE dt = '2026-12-20' AND collected_at <= '2026-12-20 15:40:00'
  ) ranked WHERE ver_rank=1 AND is_deleted=FALSE
) h ON r.receipt_id=h.receipt_id;

-- 按仓、物料、批次、时点区分，扣除已占用、冻结、待检数量（9 行）
CREATE TABLE lake.supply_chain.dwd_inventory_lot_snapshot (
  `stock_id` STRING COMMENT '库存编号',
  `plant_id` STRING COMMENT '工厂编号',
  `material_code` STRING COMMENT '物料编码',
  `warehouse_id` STRING COMMENT '仓库编号',
  `warehouse_type` STRING COMMENT '仓别',
  `qty_unit` STRING COMMENT '计量单位',
  `snapshot_time` DATETIME(6) COMMENT '库存快照时间',
  `lot_no` STRING COMMENT '库存批次号',
  `on_hand_qty` DECIMAL(18,3) COMMENT '账面数量',
  `reserved_qty` DECIMAL(18,3) COMMENT '已占用数量',
  `frozen_qty` DECIMAL(18,3) COMMENT '冻结数量',
  `pending_qty` DECIMAL(18,3) COMMENT '待检数量',
  `available_qty` DECIMAL(18,3) COMMENT '可用数量',
  `data_as_of` DATETIME(6) COMMENT '本批数据覆盖至北京时间',
  `dt` DATE COMMENT '业务日期'
);
INSERT INTO lake.supply_chain.dwd_inventory_lot_snapshot
SELECT `stock_id`, `plant_id`, `material_code`, `warehouse_id`, `warehouse_type`, `qty_unit`, `snapshot_time`, `lot_no`, `on_hand_qty`, `reserved_qty`, `frozen_qty`, `pending_qty`,
       on_hand_qty-reserved_qty-frozen_qty-pending_qty, collected_at, dt
FROM (
  SELECT * FROM (
    SELECT s.*, ROW_NUMBER() OVER (PARTITION BY stock_id, lot_no, snapshot_time ORDER BY source_version DESC, collected_at DESC) AS ver_rank
    FROM lake.supply_chain_raw.ods_inventory_lot_snapshot s WHERE dt = '2026-12-20' AND collected_at <= '2026-12-20 15:40:00'
  ) ranked WHERE ver_rank=1 AND is_deleted=FALSE
) v;

-- 一条记录代表一条工厂、用料点、物料和截止时间明确的要货明细，用要货明细编号区分。（10 行）
CREATE TABLE lake.supply_chain.dwd_material_demand_line (
  `demand_id` STRING COMMENT '要货明细编号',
  `call_off_no` STRING COMMENT '要货单号',
  `call_off_line_no` STRING COMMENT '要货行号',
  `plant_id` STRING COMMENT '工厂编号',
  `material_code` STRING COMMENT '物料编码',
  `supply_point` STRING COMMENT '用料点',
  `demand_qty` DECIMAL(18,3) COMMENT '需求数量',
  `qty_unit` STRING COMMENT '计量单位',
  `required_by_time` DATETIME(6) COMMENT '要求可用时间',
  `demand_status` STRING COMMENT '要货状态',
  `sequence_list_no` STRING COMMENT '顺序清单号',
  `data_as_of` DATETIME(6) COMMENT '本批数据覆盖至北京时间',
  `dt` DATE COMMENT '业务日期'
);
INSERT INTO lake.supply_chain.dwd_material_demand_line
SELECT `demand_id`, `call_off_no`, `call_off_line_no`, `plant_id`, `material_code`, `supply_point`, `demand_qty`, `qty_unit`, `required_by_time`, `demand_status`, `sequence_list_no`, collected_at, dt
FROM (
  SELECT * FROM (
    SELECT s.*, ROW_NUMBER() OVER (PARTITION BY demand_id ORDER BY source_version DESC, collected_at DESC) AS ver_rank
    FROM lake.supply_chain_raw.ods_call_off_line s WHERE dt = '2026-12-20' AND collected_at <= '2026-12-20 15:40:00'
  ) ranked WHERE ver_rank=1 AND is_deleted=FALSE
) src_latest;

-- 一条记录代表某趟车为一条要货明细实际装载的一份货，追溯到发货通知行，用装载明细编号区分。（14 行）
CREATE TABLE lake.supply_chain.dwd_shipment_load_line (
  `asn_line_id` STRING COMMENT '装载明细编号',
  `asn_no` STRING COMMENT '发货通知单号',
  `asn_line_no` STRING COMMENT '发货通知行号',
  `plant_id` STRING COMMENT '收货工厂编号',
  `trip_id` STRING COMMENT '车次编号',
  `demand_id` STRING COMMENT '要货明细编号',
  `supplier_id` STRING COMMENT '供应商编号',
  `material_code` STRING COMMENT '物料编码',
  `shipped_qty` DECIMAL(18,3) COMMENT '实发数量',
  `qty_unit` STRING COMMENT '计量单位',
  `line_status` STRING COMMENT '装载状态',
  `sequence_check_status` STRING COMMENT '顺序核验结果',
  `data_as_of` DATETIME(6) COMMENT '本批数据覆盖至北京时间',
  `dt` DATE COMMENT '业务日期'
);
INSERT INTO lake.supply_chain.dwd_shipment_load_line
SELECT `asn_line_id`, `asn_no`, `asn_line_no`, `plant_id`, `trip_id`, `demand_id`, `supplier_id`, `material_code`, `shipped_qty`, `qty_unit`, `line_status`, `sequence_check_status`, collected_at, dt
FROM (
  SELECT * FROM (
    SELECT s.*, ROW_NUMBER() OVER (PARTITION BY asn_line_id ORDER BY source_version DESC, collected_at DESC) AS ver_rank
    FROM lake.supply_chain_raw.ods_shipment_load_line s WHERE dt = '2026-12-20' AND collected_at <= '2026-12-20 15:40:00'
  ) ranked WHERE ver_rank=1 AND is_deleted=FALSE
) src_latest;

-- 一条记录代表一趟向指定工厂送货的运输任务，用车次编号区分。（11 行）
CREATE TABLE lake.supply_chain.dwd_transport_trip (
  `trip_id` STRING COMMENT '车次编号',
  `trip_no` STRING COMMENT '车次单号',
  `plant_id` STRING COMMENT '收货工厂编号',
  `carrier_id` STRING COMMENT '承运商编号',
  `driver_id` STRING COMMENT '计划司机编号',
  `vehicle_id` STRING COMMENT '计划车辆编号',
  `planned_depart_time` DATETIME(6) COMMENT '计划发车时间',
  `actual_depart_time` DATETIME(6) COMMENT '实际发车时间',
  `planned_arrival_time` DATETIME(6) COMMENT '计划到厂时间',
  `current_eta` DATETIME(6) COMMENT '最新预计到厂时间',
  `trip_status` STRING COMMENT '车次状态',
  `data_as_of` DATETIME(6) COMMENT '本批数据覆盖至北京时间',
  `dt` DATE COMMENT '业务日期'
);
INSERT INTO lake.supply_chain.dwd_transport_trip
SELECT `trip_id`, `trip_no`, `plant_id`, `carrier_id`, `driver_id`, `vehicle_id`, `planned_depart_time`, `actual_depart_time`, `planned_arrival_time`, `current_eta`, `trip_status`, collected_at, dt
FROM (
  SELECT * FROM (
    SELECT s.*, ROW_NUMBER() OVER (PARTITION BY trip_id ORDER BY source_version DESC, collected_at DESC) AS ver_rank
    FROM lake.supply_chain_raw.ods_transport_trip s WHERE dt = '2026-12-20' AND collected_at <= '2026-12-20 15:40:00'
  ) ranked WHERE ver_rank=1 AND is_deleted=FALSE
) src_latest;

-- 一条记录代表一次到厂预约及其对应的一次进场作业，用进场作业编号区分。（11 行）
CREATE TABLE lake.supply_chain.dwd_yard_check_in (
  `check_in_id` STRING COMMENT '进场作业编号',
  `appointment_no` STRING COMMENT '预约单号',
  `plant_id` STRING COMMENT '工厂编号',
  `trip_id` STRING COMMENT '车次编号',
  `appointment_start` DATETIME(6) COMMENT '预约开始时间',
  `appointment_end` DATETIME(6) COMMENT '预约结束时间',
  `actual_check_in_time` DATETIME(6) COMMENT '实际签到时间',
  `actual_driver_id` STRING COMMENT '实到司机编号',
  `actual_vehicle_id` STRING COMMENT '实到车辆编号',
  `dock_code` STRING COMMENT '月台号',
  `unload_start_time` DATETIME(6) COMMENT '卸货开始时间',
  `unload_end_time` DATETIME(6) COMMENT '卸货结束时间',
  `check_in_status` STRING COMMENT '进场状态',
  `data_as_of` DATETIME(6) COMMENT '本批数据覆盖至北京时间',
  `dt` DATE COMMENT '业务日期'
);
INSERT INTO lake.supply_chain.dwd_yard_check_in
SELECT a.`check_in_id`, a.`appointment_no`, a.`plant_id`, a.`trip_id`, a.`appointment_start`, a.`appointment_end`,
  g.`actual_check_in_time`, g.`actual_driver_id`, g.`actual_vehicle_id`, g.`dock_code`, g.`unload_start_time`, g.`unload_end_time`, COALESCE(g.check_in_status,'已预约'),
  a.collected_at, a.dt
FROM (
  SELECT * FROM (
    SELECT s.*, ROW_NUMBER() OVER (PARTITION BY check_in_id ORDER BY source_version DESC, collected_at DESC) AS ver_rank
    FROM lake.supply_chain_raw.ods_yard_appointment s WHERE dt = '2026-12-20' AND collected_at <= '2026-12-20 15:40:00'
  ) ranked WHERE ver_rank=1 AND is_deleted=FALSE
) a
LEFT JOIN (
  SELECT * FROM (
    SELECT s.*, ROW_NUMBER() OVER (PARTITION BY appointment_no ORDER BY source_version DESC, collected_at DESC) AS ver_rank
    FROM lake.supply_chain_raw.ods_gate_operation s WHERE dt = '2026-12-20' AND collected_at <= '2026-12-20 15:40:00'
  ) ranked WHERE ver_rank=1 AND is_deleted=FALSE
) g ON a.appointment_no=g.appointment_no;

-- 一条记录代表一个工厂、一种物料在一个仓库的当前库存余额，用稳定的库存编号区分。（7 行）
CREATE TABLE lake.supply_chain.dws_material_stock (
  `stock_id` STRING COMMENT '库存编号',
  `plant_id` STRING COMMENT '工厂编号',
  `material_code` STRING COMMENT '物料编码',
  `warehouse_id` STRING COMMENT '仓库编号',
  `warehouse_type` STRING COMMENT '仓别',
  `available_qty` DECIMAL(18,3) COMMENT '可用数量',
  `qty_unit` STRING COMMENT '计量单位',
  `snapshot_time` DATETIME(6) COMMENT '库存快照时间',
  `data_as_of` DATETIME(6) COMMENT '本批数据覆盖至北京时间',
  `dt` DATE COMMENT '业务日期'
);
INSERT INTO lake.supply_chain.dws_material_stock
SELECT stock_id,plant_id,material_code,warehouse_id,warehouse_type,
       SUM(available_qty),qty_unit,snapshot_time,MAX(data_as_of),dt
FROM (
 SELECT l.*, MAX(snapshot_time) OVER (PARTITION BY stock_id) latest_snapshot
 FROM lake.supply_chain.dwd_inventory_lot_snapshot l WHERE dt='2026-12-20'
) z WHERE snapshot_time=latest_snapshot
GROUP BY stock_id,plant_id,material_code,warehouse_id,warehouse_type,qty_unit,snapshot_time,dt;
