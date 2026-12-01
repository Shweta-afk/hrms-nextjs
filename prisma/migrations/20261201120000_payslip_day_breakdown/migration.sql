-- Store the attendance breakdown on each payslip (full days, half days, LOP
-- days) instead of guessing it from present_days. Guessing hid every even
-- number of half days: 24 full + 2 half = 25.0 looked like 25 full days.
-- Nullable: payslips made before this keep showing the old estimate.
ALTER TABLE "payslips" ADD COLUMN "full_days" DECIMAL(4,1);
ALTER TABLE "payslips" ADD COLUMN "half_days" INTEGER;
ALTER TABLE "payslips" ADD COLUMN "lop_days" DECIMAL(4,1);
