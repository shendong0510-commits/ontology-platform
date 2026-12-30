# 入厂物流资产与字段映射

## 在平台中查看与挂接

在“数据资产”中选择已配置的 Iceberg 来源，先查看 `supply_chain` 下的对象主表，需要回溯上游原始记录时再查看 `supply_chain_raw`。将主表、主键与属性逐列核对后保存到同一张改动单。

业务行存放在 Iceberg 表中，Lakekeeper 负责表目录管理，SeaweedFS 存放底层文件，Doris 通过外部目录 `lake` 提供查询。数据导入使用独立写入账号，平台查询使用只读连接，本体对象和关系定义保存在 PostgreSQL 中。

## 27 张表分层结构

| 层级 | 表数 | 用途 | 本体主表 |
| --- | ---: | --- | ---: |
| ODS | 14 | 模拟源系统抽取，保留源修订序号、删除标志、抽取时点与业务日期 | 0 |
| DIM | 6 | 工厂、物料、供应商、承运商、司机与车辆的当前档案 | 6 |
| DWD | 6 | 5 类业务明细，外加 1 张按批次和时点记录的库存明细 | 5 |
| DWS | 1 | 按工厂、物料和仓库汇总的最新可用库存 | 1 |

数仓采用 ODS、DIM、DWD、DWS 四层划分。保留 ODS 层是为了完整还原较新的 ETA 覆盖旧预测、预约与实到合并、验收与交接分离以及多批次库存快照汇总等加工过程，不会为具体问题答案单建宽表。物理表名统一使用小写层级、下划线与业务名。单日小样本以 `dt` 标识业务日期，暂未配置物理分区与持续同步。

基准抽取时间为 2026 年 12 月 20 日北京时间 15:40，库存快照截至 15:30，平台来源时区统一为 `Asia/Shanghai`。12 张主表使用 `data_as_of` 记录业务水位，表示数据覆盖截至时刻，不代表每一行都在该时刻发生。真实多日生产场景需另行补齐增量、迟到记录、冲销与历史快照保留策略。

## 对象主表速查

| 对象 | 唯一主表 | 主键列 | 样本行 | 挂接属性 |
| --- | --- | --- | ---: | ---: |
| 工厂 | `dim_plant` | `plant_id` | 2 | 2 |
| 物料 | `dim_material` | `material_code` | 4 | 5 |
| 供应商 | `dim_supplier` | `supplier_id` | 4 | 4 |
| 承运商 | `dim_carrier` | `carrier_id` | 3 | 3 |
| 司机 | `dim_driver` | `driver_id` | 14 | 4 |
| 车辆 | `dim_vehicle` | `vehicle_id` | 14 | 4 |
| 要货批次 | `dwd_material_demand_line` | `demand_id` | 10 | 11 |
| 运输车次 | `dwd_transport_trip` | `trip_id` | 11 | 12 |
| 门禁签到记录 | `dwd_yard_check_in` | `check_in_id` | 11 | 13 |
| 发货装载明细 | `dwd_shipment_load_line` | `asn_line_id` | 14 | 12 |
| 收货签收记录 | `dwd_goods_receipt_line` | `receipt_id` | 9 | 13 |
| 物料库存 | `dws_material_stock` | `stock_id` | 7 | 8 |
| 入厂物流异常处置单 | 由平台行动创建，无湖表 | `ticketId` | 暂无 | 14 个行动属性 |

12 张主表共 103 行、91 个映射属性，主键均无空值、空串或重复。只有运输车次把源表提供的 `dt` 映射为业务属性，其余表的 `dt` 与全部 `data_as_of` 仅保留作数据管理列。

## 关键加工规则与全部物理表

| 业务事实 | 加工与取值规则 |
| --- | --- |
| A2 最新预计到厂时间 | TMS 有两条记录，选取较新的 16:40 修订记录，历史 15:55 不参与当前判断 |
| 预约后未签到 | 以预约记录为起点左连实际进场作业，11 条预约保留 8 条实到与 3 条未到，未实到的人车编号留空 |
| 合格验收与用料点可用 | WMS 的 9 条验收记录左连 LES 的 8 条交接记录，保留尚未交接的验收行 |
| V01 仓可用库存 | 对同一库存编号取最新完整快照，各批次账面量扣除互斥的占用、冻结和待检后再按仓汇总，旧快照的 40 套不累加 |

下表列出全部 27 张物理表。ODS 行数包含上游历史修订行，其余各层均通过 SQL 从上游表加工生成。

| 表名 | 行数 | 直接来源 | 内容说明 |
| --- | ---: | --- | --- |
| `ods_call_off_line` | 10 | 模拟源系统 | APS / MES 要货批次源记录 |
| `ods_carrier` | 3 | 模拟源系统 | TMS 承运商源记录 |
| `ods_driver` | 14 | 模拟源系统 | TMS / YMS 司机源记录 |
| `ods_gate_operation` | 8 | 模拟源系统 | YMS 实到人车及月台作业 |
| `ods_goods_receipt_line` | 9 | 模拟源系统 | WMS 按验收行记录合格、拒收和入账 |
| `ods_inventory_lot_snapshot` | 9 | 模拟源系统 | WMS 库存批次全量快照，数量按互斥状态拆分 |
| `ods_material` | 4 | 模拟源系统 | PLM / ERP 物料源记录 |
| `ods_plant` | 2 | 模拟源系统 | ERP / MDM 工厂源记录 |
| `ods_shipment_load_line` | 14 | 模拟源系统 | SRM / TMS 发货装载明细源记录 |
| `ods_supplier` | 4 | 模拟源系统 | SRM 供应商源记录 |
| `ods_supply_point_handover` | 8 | 模拟源系统 | LES 按收货明细确认用料点交接 |
| `ods_transport_trip` | 12 | 模拟源系统 | TMS 运输车次源记录 |
| `ods_vehicle` | 14 | 模拟源系统 | TMS / YMS 车辆源记录 |
| `ods_yard_appointment` | 11 | 模拟源系统 | YMS 到厂预约和时间窗 |
| `dim_carrier` | 3 | `ods_carrier` | 一条记录代表一家承运企业，用承运商编号区分 |
| `dim_driver` | 14 | `ods_driver` | 一条记录代表一名备案司机，用司机编号区分 |
| `dim_material` | 4 | `ods_material` | 一条记录代表一个可独立识别的物料品种，用物料编码区分 |
| `dim_plant` | 2 | `ods_plant` | 一条记录代表一座实际制造基地，用工厂编号区分 |
| `dim_supplier` | 4 | `ods_supplier` | 一条记录代表一家已备案的供应商，用供应商编号区分 |
| `dim_vehicle` | 14 | `ods_vehicle` | 一条记录代表一辆备案货车，用车辆编号区分 |
| `dwd_goods_receipt_line` | 9 | `ods_goods_receipt_line`、`ods_supply_point_handover` | 一条记录代表对一条装载明细的一次验收结果，用收货明细编号区分 |
| `dwd_inventory_lot_snapshot` | 9 | `ods_inventory_lot_snapshot` | 按仓、物料、批次、时点区分，扣除已占用、冻结与待检数量 |
| `dwd_material_demand_line` | 10 | `ods_call_off_line` | 一条记录代表一条工厂、用料点、物料和截止时间明确的要货明细，用要货明细编号区分 |
| `dwd_shipment_load_line` | 14 | `ods_shipment_load_line` | 一条记录代表某趟车为一条要货明细实际装载的一份货，追溯到发货通知行，用装载明细编号区分 |
| `dwd_transport_trip` | 11 | `ods_transport_trip` | 一条记录代表一趟向指定工厂送货的运输任务，用车次编号区分 |
| `dwd_yard_check_in` | 11 | `ods_yard_appointment`、`ods_gate_operation` | 一条记录代表一次到厂预约及其对应的一次进场作业，用进场作业编号区分 |
| `dws_material_stock` | 7 | `dwd_inventory_lot_snapshot` | 一条记录代表一个工厂、一种物料在一个仓库的当前库存余额，用稳定的库存编号区分 |

## 业务属性与物理列明细

### 工厂 · Plant

一条记录代表一座实际制造基地，用工厂编号区分，主表为 `dim_plant`。

| 属性 | 接口名 | 物理列 | 类型 | 用途 |
| --- | --- | --- | --- | --- |
| 工厂编号 | `plantId` | `plant_id` | string | 主键 |
| 工厂名称 | `plantName` | `plant_name` | string | 标题 |

### 物料 · Material

一条记录代表一个可独立识别的物料品种，用物料编码区分，主表为 `dim_material`。

| 属性 | 接口名 | 物理列 | 类型 | 用途 |
| --- | --- | --- | --- | --- |
| 物料编码 | `materialCode` | `material_code` | string | 主键 |
| 物料名称 | `materialName` | `material_name` | string | 标题 |
| 供货模式 | `supplyMode` | `supply_mode` | string |  |
| 基本计量单位 | `baseUnit` | `base_unit` | string |  |
| 是否停线关键件 | `isKeyPart` | `is_key_part` | boolean |  |

### 供应商 · Supplier

一条记录代表一家已备案的供应商，用供应商编号区分，主表为 `dim_supplier`。

| 属性 | 接口名 | 物理列 | 类型 | 用途 |
| --- | --- | --- | --- | --- |
| 供应商编号 | `supplierId` | `supplier_id` | string | 主键 |
| 供应商名称 | `supplierName` | `supplier_name` | string | 标题 |
| 所在城市 | `city` | `city` | string |  |
| 是否设有 VMI 仓 | `hasVmi` | `has_vmi` | boolean |  |

### 承运商 · Carrier

一条记录代表一家承运企业，用承运商编号区分，主表为 `dim_carrier`。

| 属性 | 接口名 | 物理列 | 类型 | 用途 |
| --- | --- | --- | --- | --- |
| 承运商编号 | `carrierId` | `carrier_id` | string | 主键 |
| 承运商名称 | `carrierName` | `carrier_name` | string | 标题 |
| 调度电话 | `dispatcherPhone` | `dispatcher_phone` | string |  |

### 司机 · Driver

一条记录代表一名备案司机，用司机编号区分，主表为 `dim_driver`。

| 属性 | 接口名 | 物理列 | 类型 | 用途 |
| --- | --- | --- | --- | --- |
| 司机编号 | `driverId` | `driver_id` | string | 主键、标题 |
| 司机显示名 | `driverName` | `driver_name` | string | 敏感 |
| 承运商编号 | `carrierId` | `carrier_id` | string |  |
| 入厂资格状态 | `entryPermitStatus` | `entry_permit_status` | string | status |

### 车辆 · Vehicle

一条记录代表一辆备案货车，用车辆编号区分，主表为 `dim_vehicle`。

| 属性 | 接口名 | 物理列 | 类型 | 用途 |
| --- | --- | --- | --- | --- |
| 车辆编号 | `vehicleId` | `vehicle_id` | string | 主键、标题 |
| 车牌号 | `plateNo` | `plate_no` | string | 敏感 |
| 承运商编号 | `carrierId` | `carrier_id` | string |  |
| 门禁备案状态 | `gateAuthStatus` | `gate_auth_status` | string | status |

### 要货批次 · MaterialDemand

一条记录代表一条工厂、用料点、物料和截止时间明确的要货明细，用要货明细编号区分，主表为 `dwd_material_demand_line`。

| 属性 | 接口名 | 物理列 | 类型 | 用途 |
| --- | --- | --- | --- | --- |
| 要货明细编号 | `demandId` | `demand_id` | string | 主键 |
| 要货单号 | `callOffNo` | `call_off_no` | string | 标题 |
| 要货行号 | `callOffLineNo` | `call_off_line_no` | string |  |
| 工厂编号 | `plantId` | `plant_id` | string | 工厂范围 |
| 物料编码 | `materialCode` | `material_code` | string |  |
| 用料点 | `supplyPoint` | `supply_point` | string |  |
| 需求数量 | `demandQty` | `demand_qty` | decimal(18,3) | quantity |
| 计量单位 | `qtyUnit` | `qty_unit` | string |  |
| 要求可用时间 | `requiredByTime` | `required_by_time` | timestamp | deadline |
| 要货状态 | `demandStatus` | `demand_status` | string | status |
| 顺序清单号 | `sequenceListNo` | `sequence_list_no` | string |  |

### 运输车次 · TransportTrip

一条记录代表一趟向指定工厂送货的运输任务，用车次编号区分，主表为 `dwd_transport_trip`。`dt` 沿用运输源表 `ods_transport_trip` 对应有效行的业务日期。发布前需核对业务日期逐行有值且与源表一致，缺少业务日期时不能仅凭尾号断定车次唯一，也不能从单号或计划时间反推。

| 属性 | 接口名 | 物理列 | 类型 | 用途 |
| --- | --- | --- | --- | --- |
| 车次编号 | `tripId` | `trip_id` | string | 主键 |
| 车次单号 | `tripNo` | `trip_no` | string | 标题 |
| 车次业务日期 | `businessDate` | `dt` | date | 按工厂和业务日筛选车次 |
| 收货工厂编号 | `plantId` | `plant_id` | string | 工厂范围 |
| 承运商编号 | `carrierId` | `carrier_id` | string |  |
| 计划司机编号 | `driverId` | `driver_id` | string |  |
| 计划车辆编号 | `vehicleId` | `vehicle_id` | string |  |
| 计划发车时间 | `plannedDepartTime` | `planned_depart_time` | timestamp | plannedTime |
| 实际发车时间 | `actualDepartTime` | `actual_depart_time` | timestamp | actualTime |
| 计划到厂时间 | `plannedArrivalTime` | `planned_arrival_time` | timestamp | plannedTime |
| 最新预计到厂时间 | `currentEta` | `current_eta` | timestamp |  |
| 车次状态 | `tripStatus` | `trip_status` | string | status |

### 门禁签到记录 · YardCheckIn

一条记录代表一次到厂预约及其对应的一次进场作业，用进场作业编号区分，主表为 `dwd_yard_check_in`。

| 属性 | 接口名 | 物理列 | 类型 | 用途 |
| --- | --- | --- | --- | --- |
| 进场作业编号 | `checkInId` | `check_in_id` | string | 主键 |
| 预约单号 | `appointmentNo` | `appointment_no` | string | 标题 |
| 工厂编号 | `plantId` | `plant_id` | string | 工厂范围 |
| 车次编号 | `tripId` | `trip_id` | string |  |
| 预约开始时间 | `appointmentStart` | `appointment_start` | timestamp | plannedTime |
| 预约结束时间 | `appointmentEnd` | `appointment_end` | timestamp | plannedTime |
| 实际签到时间 | `actualCheckInTime` | `actual_check_in_time` | timestamp | actualTime |
| 实到司机编号 | `actualDriverId` | `actual_driver_id` | string |  |
| 实到车辆编号 | `actualVehicleId` | `actual_vehicle_id` | string |  |
| 月台号 | `dockCode` | `dock_code` | string |  |
| 卸货开始时间 | `unloadStartTime` | `unload_start_time` | timestamp | actualTime |
| 卸货结束时间 | `unloadEndTime` | `unload_end_time` | timestamp | actualTime |
| 进场状态 | `checkInStatus` | `check_in_status` | string | status |

### 发货装载明细 · AsnLine

一条记录代表某趟车为一条要货明细实际装载的一份货，追溯到发货通知行，用装载明细编号区分，主表为 `dwd_shipment_load_line`。

| 属性 | 接口名 | 物理列 | 类型 | 用途 |
| --- | --- | --- | --- | --- |
| 装载明细编号 | `asnLineId` | `asn_line_id` | string | 主键 |
| 发货通知单号 | `asnNo` | `asn_no` | string | 标题 |
| 发货通知行号 | `asnLineNo` | `asn_line_no` | string |  |
| 收货工厂编号 | `plantId` | `plant_id` | string | 工厂范围 |
| 车次编号 | `tripId` | `trip_id` | string |  |
| 要货明细编号 | `demandId` | `demand_id` | string |  |
| 供应商编号 | `supplierId` | `supplier_id` | string |  |
| 物料编码 | `materialCode` | `material_code` | string |  |
| 实发数量 | `shippedQty` | `shipped_qty` | decimal(18,3) | quantity |
| 计量单位 | `qtyUnit` | `qty_unit` | string |  |
| 装载状态 | `lineStatus` | `line_status` | string | status |
| 顺序核验结果 | `sequenceCheckStatus` | `sequence_check_status` | string | status |

### 收货签收记录 · GoodsReceipt

一条记录代表对一条装载明细的一次验收结果，用收货明细编号区分，主表为 `dwd_goods_receipt_line`。

| 属性 | 接口名 | 物理列 | 类型 | 用途 |
| --- | --- | --- | --- | --- |
| 收货明细编号 | `receiptId` | `receipt_id` | string | 主键 |
| 收货单号 | `receiptNo` | `receipt_no` | string | 标题 |
| 收货行号 | `receiptLineNo` | `receipt_line_no` | string |  |
| 工厂编号 | `plantId` | `plant_id` | string | 工厂范围 |
| 装载明细编号 | `asnLineId` | `asn_line_id` | string |  |
| 要货明细编号 | `demandId` | `demand_id` | string |  |
| 合格实收数量 | `qualifiedQty` | `qualified_qty` | decimal(18,3) | quantity |
| 拒收数量 | `rejectedQty` | `rejected_qty` | decimal(18,3) | quantity |
| 计量单位 | `qtyUnit` | `qty_unit` | string |  |
| 验收完成时间 | `occurredAt` | `occurred_at` | timestamp | actualTime |
| 仓库入账时间 | `postedAt` | `posted_at` | timestamp | actualTime |
| 入账状态 | `postingStatus` | `posting_status` | string | status |
| 用料点可用时间 | `availableAt` | `available_at` | timestamp | actualTime |

### 物料库存 · MaterialStock

一条记录代表一个工厂、一种物料在一个仓库的当前库存余额，用稳定的库存编号区分，主表为 `dws_material_stock`。

| 属性 | 接口名 | 物理列 | 类型 | 用途 |
| --- | --- | --- | --- | --- |
| 库存编号 | `stockId` | `stock_id` | string | 主键、标题 |
| 工厂编号 | `plantId` | `plant_id` | string | 工厂范围 |
| 物料编码 | `materialCode` | `material_code` | string |  |
| 仓库编号 | `warehouseId` | `warehouse_id` | string |  |
| 仓别 | `warehouseType` | `warehouse_type` | string |  |
| 可用数量 | `availableQty` | `available_qty` | decimal(18,3) | quantity |
| 计量单位 | `qtyUnit` | `qty_unit` | string |  |
| 库存快照时间 | `snapshotTime` | `snapshot_time` | timestamp |  |

## 关系核对

以下 20 条表数据关系在样例数据中均全部命中非空外键。两条异常处置单关系需在创建行动工单后再核对两端关联。两条实到关系中的 3 条空值来自尚未签到的预约。

| 链接 | 核对依据 | 命中 / 非空 | 空值 |
| --- | --- | --- | ---: |
| 承运商签约司机 | 司机 · `carrier_id` | 14 / 14 | 0 |
| 承运商备案车辆 | 车辆 · `carrier_id` | 14 / 14 | 0 |
| 工厂到货车次 | 运输车次 · `plant_id` | 11 / 11 | 0 |
| 承运商执行车次 | 运输车次 · `carrier_id` | 11 / 11 | 0 |
| 司机派车安排 | 运输车次 · `driver_id` | 11 / 11 | 0 |
| 车辆派车安排 | 运输车次 · `vehicle_id` | 11 / 11 | 0 |
| 车次入厂记录 | 门禁签到记录 · `trip_id` | 11 / 11 | 0 |
| 司机实到记录 | 门禁签到记录 · `actual_driver_id` | 8 / 8 | 3 |
| 车辆实到记录 | 门禁签到记录 · `actual_vehicle_id` | 8 / 8 | 3 |
| 工厂要货批次 | 要货批次 · `plant_id` | 10 / 10 | 0 |
| 物料要货批次 | 要货批次 · `material_code` | 10 / 10 | 0 |
| 物料发货明细 | 发货装载明细 · `material_code` | 14 / 14 | 0 |
| 供应商发货明细 | 发货装载明细 · `supplier_id` | 14 / 14 | 0 |
| 车次装载明细 | 发货装载明细 · `trip_id` | 14 / 14 | 0 |
| 要货分车明细 | 发货装载明细 · `demand_id` | 14 / 14 | 0 |
| 装载明细分次验收 | 收货签收记录 · `asn_line_id` | 9 / 9 | 0 |
| 要货批次实收 | 收货签收记录 · `demand_id` | 9 / 9 | 0 |
| 工厂库存分布 | 物料库存 · `plant_id` | 7 / 7 | 0 |
| 物料库存分布 | 物料库存 · `material_code` | 7 / 7 | 0 |
| 要货批次关联异常处置单 | 入厂物流异常处置单 · `demandId` | 待行动供数 | — |
| 运输车次关联异常处置单 | 入厂物流异常处置单 · `tripId` | 待行动供数 | — |
| 要货与运输车次 | 装载明细的要货与车次同时匹配 | 14 / 14 | 0 |

## 建模与装载约束

挂接主表时须保留原有分组、主键、关系与访问权限设置。入厂物流异常处置单由 [创建、更新与关闭三个行动](../model/actions.md) 维护，不绑定湖表。

- [建表与装载 SQL](seed.sql) 仅在隔离的空目录执行一次。少量源记录保留了上游历史修订，加工层按修订序号选取有效行。
- [查询视图 SQL](views.sql) 在源表和加工表就绪后执行，用于为函数与查询提供稳定读取视图。
- 送审发布前需复核计划时间与实际时间的配对、行动提交角色以及跨厂数据隔离规则。
