-- V9: legacy Operator.employeeId and Operator.staffEmployeeId are @unique: one login per person. V2/V3 gave them
-- composite FKs but not the uniqueness, so the Spring port could link an employee to a second login (re-creating a
-- deleted login's username relinks the employee while the archived login still points at it; legacy refuses that).
--
-- Rows that already violate it can only come from that pre-V9 path: an ARCHIVED login sharing its link with another
-- login. The archived one gives up the link (it can't sign in; its history keeps its own id and deleted_username).
UPDATE sim_operator o SET staff_employee_id = NULL
WHERE o.deleted_at IS NOT NULL AND o.staff_employee_id IS NOT NULL
  AND EXISTS (SELECT 1 FROM sim_operator p WHERE p.environment_id = o.environment_id AND p.staff_employee_id = o.staff_employee_id
              AND p.id <> o.id AND (p.deleted_at IS NULL OR p.id < o.id));
UPDATE sim_operator o SET employee_id = NULL
WHERE o.deleted_at IS NOT NULL AND o.employee_id IS NOT NULL
  AND EXISTS (SELECT 1 FROM sim_operator p WHERE p.environment_id = o.environment_id AND p.employee_id = o.employee_id
              AND p.id <> o.id AND (p.deleted_at IS NULL OR p.id < o.id));

ALTER TABLE sim_operator ADD CONSTRAINT sim_operator_staff_employee_id_key UNIQUE (environment_id, staff_employee_id);
ALTER TABLE sim_operator ADD CONSTRAINT sim_operator_employee_id_key UNIQUE (environment_id, employee_id);
