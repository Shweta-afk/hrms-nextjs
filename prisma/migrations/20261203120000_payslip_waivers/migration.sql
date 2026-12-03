-- Waivers HR records explicitly (Export for Review columns or Edit Payslip),
-- so payslips show exactly what was waived instead of guessing it from the
-- difference between the system's deductions and HR's final amount.
-- Nullable: payslips adjusted before this keep the old comparison.
ALTER TABLE "payslips" ADD COLUMN "waivers" JSONB;
