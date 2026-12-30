-- 只读视图与登记清单逐列对应。请先确认目标数据库与视图名可用于本示例，源表可读。
CREATE DATABASE IF NOT EXISTS internal.ontology_views;

-- 以收货行为准，同一装载明细允许分次验收。使用时按需限定要货行和截止时刻，另核顺序与计量单位。
CREATE VIEW internal.ontology_views.v_handed_over_receipts AS
SELECT receipt_id, receipt_no, receipt_line_no, plant_id, asn_line_id, demand_id,
       qualified_qty, rejected_qty, qty_unit, occurred_at, posted_at, posting_status, available_at
FROM lake.supply_chain.dwd_goods_receipt_line
WHERE posting_status = '已入账'
  AND qualified_qty > 0
  AND occurred_at IS NOT NULL
  AND posted_at IS NOT NULL
  AND available_at IS NOT NULL;

-- 只对比车次计划与最新预计到厂时间。任一时间缺失的车次不纳入，是否影响要货时限需另核。
CREATE VIEW internal.ontology_views.v_delayed_inbound_trips AS
SELECT trip_id, trip_no, plant_id, carrier_id, trip_status,
       planned_arrival_time, current_eta
FROM lake.supply_chain.dwd_transport_trip
WHERE trip_status = '在途'
  AND current_eta > planned_arrival_time;
