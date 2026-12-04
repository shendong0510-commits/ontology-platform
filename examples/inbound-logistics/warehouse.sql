-- Synthetic inbound shipment. Times carry their UTC offset so the host timezone is immaterial.
CREATE SCHEMA inbound;

CREATE TABLE inbound.dim_carrier (
    carrier_id VARCHAR,
    carrier_name VARCHAR
);
INSERT INTO inbound.dim_carrier VALUES
    ('CAR-A', '承运商A');

CREATE TABLE inbound.dim_driver (
    driver_id VARCHAR,
    driver_name VARCHAR
);
INSERT INTO inbound.dim_driver VALUES
    ('DRV-A', '司机A');

CREATE TABLE inbound.dim_material (
    material_id VARCHAR,
    material_name VARCHAR,
    base_unit VARCHAR,
    usage_note VARCHAR,
    common_name VARCHAR
);
INSERT INTO inbound.dim_material VALUES
    ('MAT-A', '车门线束总成', '套', '连接车门内的开关、电机与车身电路。', '门线束');

CREATE TABLE inbound.dim_plant (
    plant_code VARCHAR,
    plant_name VARCHAR
);
INSERT INTO inbound.dim_plant VALUES
    ('PLANT-A', '工厂A');

CREATE TABLE inbound.dim_site (
    site_id VARCHAR,
    site_name VARCHAR,
    site_kind VARCHAR
);
INSERT INTO inbound.dim_site VALUES
    ('SITE-P', '供应商A提货区', '供应商提货点'),
    ('SITE-D', '工厂A收货区', '工厂收货点');

CREATE TABLE inbound.dim_supplier (
    supplier_id VARCHAR,
    supplier_name VARCHAR
);
INSERT INTO inbound.dim_supplier VALUES
    ('SUP-A', '供应商A');

CREATE TABLE inbound.dim_vehicle (
    vehicle_id VARCHAR,
    plate_no VARCHAR
);
INSERT INTO inbound.dim_vehicle VALUES
    ('VEH-A', '演示车辆A');

CREATE TABLE inbound.dim_warehouse (
    warehouse_id VARCHAR,
    warehouse_name VARCHAR
);
INSERT INTO inbound.dim_warehouse VALUES
    ('WH-A', '工厂A收货仓');

CREATE TABLE inbound.dwd_dispatch_record (
    dispatch_id VARCHAR,
    effective_from TIMESTAMP WITH TIME ZONE,
    effective_to TIMESTAMP WITH TIME ZONE,
    trip_id VARCHAR,
    driver_id VARCHAR,
    vehicle_id VARCHAR,
    source_system VARCHAR,
    source_record_id VARCHAR,
    ingested_at TIMESTAMP WITH TIME ZONE
);
INSERT INTO inbound.dwd_dispatch_record VALUES
    ('DSP-001', '2026-12-02 06:00:00+08:00', NULL, 'TRIP-001', 'DRV-A', 'VEH-A', 'TMS', 'DEMO-DISPATCH-001', '2026-12-02 06:01:00+08:00');

CREATE TABLE inbound.dwd_goods_receipt_line (
    receipt_line_id VARCHAR,
    receipt_no VARCHAR,
    line_no VARCHAR,
    received_at TIMESTAMP WITH TIME ZONE,
    received_quantity DECIMAL(18,3),
    unit VARCHAR,
    short_quantity DECIMAL(18,3),
    damaged_quantity DECIMAL(18,3),
    discrepancy_note VARCHAR,
    waybill_line_id VARCHAR,
    warehouse_id VARCHAR,
    source_system VARCHAR,
    source_record_id VARCHAR,
    ingested_at TIMESTAMP WITH TIME ZONE
);
INSERT INTO inbound.dwd_goods_receipt_line VALUES
    ('RC-L-001', 'RC-DEMO-01', '1', '2026-12-02 10:50:00+08:00', 55, '套', 0, 0, NULL, 'WL-001', 'WH-A', 'WMS', 'DEMO-RECEIPT-001', '2026-12-02 10:52:00+08:00'),
    ('RC-L-002', 'RC-DEMO-02', '1', '2026-12-02 11:26:00+08:00', 55, '套', 0, 0, NULL, 'WL-001', 'WH-A', 'WMS', 'DEMO-RECEIPT-002', '2026-12-02 11:28:00+08:00');

CREATE TABLE inbound.dwd_inbound_request_line (
    request_line_id VARCHAR,
    request_no VARCHAR,
    line_no VARCHAR,
    requested_quantity DECIMAL(18,3),
    unit VARCHAR,
    arrival_window_start TIMESTAMP WITH TIME ZONE,
    arrival_window_end TIMESTAMP WITH TIME ZONE,
    material_id VARCHAR,
    supplier_id VARCHAR,
    plant_code VARCHAR,
    required_receiving_site_id VARCHAR,
    source_system VARCHAR,
    source_record_id VARCHAR,
    ingested_at TIMESTAMP WITH TIME ZONE
);
INSERT INTO inbound.dwd_inbound_request_line VALUES
    ('RL-20261202-001', 'REQ-DEMO-001', '1', 110, '套', '2026-12-02 09:40:00+08:00', '2026-12-02 10:00:00+08:00', 'MAT-A', 'SUP-A', 'PLANT-A', 'SITE-D', 'ERP', 'DEMO-REQUEST-001', '2026-12-02 06:01:00+08:00');

CREATE TABLE inbound.dwd_pickup_readiness (
    readiness_id VARCHAR,
    ready_at TIMESTAMP WITH TIME ZONE,
    ready_quantity DECIMAL(18,3),
    unit VARCHAR,
    request_line_id VARCHAR,
    source_system VARCHAR,
    source_record_id VARCHAR,
    ingested_at TIMESTAMP WITH TIME ZONE
);
INSERT INTO inbound.dwd_pickup_readiness VALUES
    ('READY-001', '2026-12-02 07:00:00+08:00', 110, '套', 'RL-20261202-001', 'SRM', 'DEMO-READY-001', '2026-12-02 07:01:00+08:00');

CREATE TABLE inbound.dwd_stop_eta (
    eta_id VARCHAR,
    updated_at TIMESTAMP WITH TIME ZONE,
    estimated_arrival_at TIMESTAMP WITH TIME ZONE,
    stop_id VARCHAR,
    source_system VARCHAR,
    source_record_id VARCHAR,
    ingested_at TIMESTAMP WITH TIME ZONE
);
INSERT INTO inbound.dwd_stop_eta VALUES
    ('ETA-001', '2026-12-02 09:10:00+08:00', '2026-12-02 10:06:00+08:00', 'STOP-D', 'TMS', 'DEMO-ETA-001', '2026-12-02 09:11:00+08:00');

CREATE TABLE inbound.dwd_stop_event (
    event_id VARCHAR,
    event_kind VARCHAR,
    occurred_at TIMESTAMP WITH TIME ZONE,
    stop_id VARCHAR,
    source_system VARCHAR,
    source_record_id VARCHAR,
    ingested_at TIMESTAMP WITH TIME ZONE
);
INSERT INTO inbound.dwd_stop_event VALUES
    ('EV-001', '签到', '2026-12-02 07:52:00+08:00', 'STOP-P', 'TMS_APP', 'DEMO-EVENT-001', '2026-12-02 07:53:00+08:00'),
    ('EV-002', '发车', '2026-12-02 08:12:00+08:00', 'STOP-P', 'TMS_APP', 'DEMO-EVENT-002', '2026-12-02 08:13:00+08:00'),
    ('EV-003', '签到', '2026-12-02 10:06:00+08:00', 'STOP-D', 'TMS_APP', 'DEMO-EVENT-003', '2026-12-02 10:07:00+08:00'),
    ('EV-004', '进门', '2026-12-02 10:12:00+08:00', 'STOP-D', 'YMS', 'DEMO-EVENT-004', '2026-12-02 10:13:00+08:00'),
    ('EV-005', '开始卸货', '2026-12-02 10:28:00+08:00', 'STOP-D', 'WMS', 'DEMO-EVENT-005', '2026-12-02 10:29:00+08:00'),
    ('EV-006', '卸货完成', '2026-12-02 10:45:00+08:00', 'STOP-D', 'WMS', 'DEMO-EVENT-006', '2026-12-02 10:46:00+08:00');

CREATE TABLE inbound.dwd_transport_trip (
    trip_id VARCHAR,
    planned_departure_at TIMESTAMP WITH TIME ZONE,
    operating_carrier_id VARCHAR,
    source_system VARCHAR,
    source_record_id VARCHAR,
    ingested_at TIMESTAMP WITH TIME ZONE
);
INSERT INTO inbound.dwd_transport_trip VALUES
    ('TRIP-001', '2026-12-02 07:45:00+08:00', 'CAR-A', 'TMS', 'DEMO-TRIP-001', '2026-12-02 06:05:00+08:00');

CREATE TABLE inbound.dwd_trip_stop (
    stop_id VARCHAR,
    stop_sequence INTEGER,
    stop_kind VARCHAR,
    appointment_start TIMESTAMP WITH TIME ZONE,
    appointment_end TIMESTAMP WITH TIME ZONE,
    trip_id VARCHAR,
    site_id VARCHAR,
    source_system VARCHAR,
    source_record_id VARCHAR,
    ingested_at TIMESTAMP WITH TIME ZONE
);
INSERT INTO inbound.dwd_trip_stop VALUES
    ('STOP-P', 1, '提货', '2026-12-02 07:00:00+08:00', '2026-12-02 07:20:00+08:00', 'TRIP-001', 'SITE-P', 'TMS', 'DEMO-STOP-P', '2026-12-02 06:06:00+08:00'),
    ('STOP-D', 2, '交货', '2026-12-02 09:40:00+08:00', '2026-12-02 10:00:00+08:00', 'TRIP-001', 'SITE-D', 'TMS', 'DEMO-STOP-D', '2026-12-02 06:06:00+08:00');

CREATE TABLE inbound.dwd_waybill (
    waybill_id VARCHAR,
    waybill_no VARCHAR,
    issuing_carrier_id VARCHAR,
    source_system VARCHAR,
    source_record_id VARCHAR,
    ingested_at TIMESTAMP WITH TIME ZONE
);
INSERT INTO inbound.dwd_waybill VALUES
    ('WB-001', 'WB-DEMO-001', 'CAR-A', 'TMS', 'DEMO-WAYBILL-001', '2026-12-02 06:07:00+08:00');

CREATE TABLE inbound.dwd_waybill_line (
    waybill_line_id VARCHAR,
    line_no VARCHAR,
    unit VARCHAR,
    loaded_quantity DECIMAL(18,3),
    waybill_id VARCHAR,
    request_line_id VARCHAR,
    trip_id VARCHAR,
    pickup_stop_id VARCHAR,
    delivery_stop_id VARCHAR,
    source_system VARCHAR,
    source_record_id VARCHAR,
    ingested_at TIMESTAMP WITH TIME ZONE
);
INSERT INTO inbound.dwd_waybill_line VALUES
    ('WL-001', '1', '套', 110, 'WB-001', 'RL-20261202-001', 'TRIP-001', 'STOP-P', 'STOP-D', 'TMS', 'DEMO-LINE-001', '2026-12-02 06:08:00+08:00');
