CREATE OR REPLACE FUNCTION skip_hr_admin_attendance()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  -- Older app versions also write attendance rows when approving leave.
  -- Skip the attendance write so the leave approval can still commit.
  IF EXISTS (SELECT 1 FROM employees WHERE id = NEW.employee_id AND role = 'HR_ADMIN') THEN
    RETURN NULL;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE TRIGGER skip_hr_admin_attendance
BEFORE INSERT OR UPDATE ON attendances
FOR EACH ROW EXECUTE FUNCTION skip_hr_admin_attendance();
