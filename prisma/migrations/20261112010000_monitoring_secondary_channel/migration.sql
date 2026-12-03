-- Secondary measurement channel for monitoring sensors (additive).
ALTER TABLE "MonitorSensor" ADD COLUMN "lastValue2" REAL;
ALTER TABLE "SensorSample" ADD COLUMN "value2" REAL;
