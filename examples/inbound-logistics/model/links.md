# 入厂物流链接类型

建模时先建立以下 21 条一对多链接，再通过发货装载明细建立要货批次与运输车次之间的多对多链接。下表按“一端到多端”的方向列出每条链接的 API 名、多端外键与双向访问名，外键指向对应 [一端的主键](objects.md#对象速查)。

| 链接名称 | API 名 | 一端 → 多端 | 多端外键 | 一端访问多端 | 多端访问一端 |
| --- | --- | --- | --- | --- | --- |
| 承运商签约司机 | `CarrierDrivers` | 承运商 → 司机 | `carrierId` | `drivers` | `carrier` |
| 承运商备案车辆 | `CarrierVehicles` | 承运商 → 车辆 | `carrierId` | `vehicles` | `carrier` |
| 工厂到货车次 | `PlantInboundTrips` | 工厂 → 运输车次 | `plantId` | `inboundTrips` | `plant` |
| 承运商执行车次 | `CarrierTransportTrips` | 承运商 → 运输车次 | `carrierId` | `transportTrips` | `carrier` |
| 司机派车安排 | `DriverAssignedTrips` | 司机 → 运输车次 | `driverId` | `assignedTrips` | `plannedDriver` |
| 车辆派车安排 | `VehicleAssignedTrips` | 车辆 → 运输车次 | `vehicleId` | `assignedTrips` | `plannedVehicle` |
| 车次入厂记录 | `TripYardCheckIns` | 运输车次 → 门禁签到记录 | `tripId` | `yardCheckIns` | `trip` |
| 司机实到记录 | `DriverActualCheckIns` | 司机 → 门禁签到记录 | `actualDriverId` | `actualCheckIns` | `actualDriver` |
| 车辆实到记录 | `VehicleActualCheckIns` | 车辆 → 门禁签到记录 | `actualVehicleId` | `actualCheckIns` | `actualVehicle` |
| 工厂要货批次 | `PlantMaterialDemands` | 工厂 → 要货批次 | `plantId` | `materialDemands` | `plant` |
| 物料要货批次 | `MaterialDemandBatches` | 物料 → 要货批次 | `materialCode` | `materialDemands` | `material` |
| 物料发货明细 | `MaterialAsnLines` | 物料 → 发货装载明细 | `materialCode` | `shipmentLines` | `material` |
| 供应商发货明细 | `SupplierAsnLines` | 供应商 → 发货装载明细 | `supplierId` | `shipmentLines` | `supplier` |
| 车次装载明细 | `TripAsnLines` | 运输车次 → 发货装载明细 | `tripId` | `shipmentLines` | `trip` |
| 要货分车明细 | `DemandAsnLines` | 要货批次 → 发货装载明细 | `demandId` | `shipmentLines` | `demand` |
| 装载明细分次验收 | `AsnLineGoodsReceipts` | 发货装载明细 → 收货签收记录 | `asnLineId` | `receipts` | `shipmentLine` |
| 要货批次实收 | `DemandGoodsReceipts` | 要货批次 → 收货签收记录 | `demandId` | `receipts` | `demand` |
| 工厂库存分布 | `PlantMaterialStocks` | 工厂 → 物料库存 | `plantId` | `materialStocks` | `plant` |
| 物料库存分布 | `MaterialStockBalances` | 物料 → 物料库存 | `materialCode` | `stockBalances` | `material` |
| 要货批次关联异常处置单 | `DemandRemediationTickets` | 要货批次 → 入厂物流异常处置单 | `demandId` | `remediationTickets` | `demand` |
| 运输车次关联异常处置单 | `TripRemediationTickets` | 运输车次 → 入厂物流异常处置单 | `tripId` | `remediationTickets` | `trip` |

## 要货与运输车次多对多链接

多对多链接 `DemandTransportTrips` 经由 `AsnLine` 关联 `DemandAsnLines` 与 `TripAsnLines`。从要货批次查车次使用 `transportTrips`，从运输车次查要货批次使用 `materialDemands`。

核对拆车送货和一车拼载时，须以发货装载明细为粒度。同一批要货在同一趟车上存在多条明细时只计一趟车，分车数量按装载明细逐行汇总。

例如 A2 同时装载了主驾座椅和内饰板，两条要货的截止时间分别是 16:00 与 16:30，必须沿装载明细逐行核对。直接按整车汇总会混淆不同批次与不同计量单位。

## 核对关系

请对照 [关系核对](../warehouse/mapping.md#关系核对) 检查各条链接的非空外键覆盖情况。尚未签到的预约允许实到司机与实到车辆为空。异常处置单必须关联要货批次，关联车次为可选项。在尚未创建处置单记录前，两条处置单关联关系须待有实际或演练工单后再验证两端连通性。
