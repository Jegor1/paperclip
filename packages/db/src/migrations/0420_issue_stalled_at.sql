-- AGE-9189: indicatore «stalled» per i task con domanda passata al revisore di riserva. Additivo.
ALTER TABLE "issues" ADD COLUMN "stalled_at" timestamp with time zone;
