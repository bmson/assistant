CREATE TABLE "commitment_snooze_receipts" (
	"commitment_id" uuid NOT NULL,
	"operation_id" uuid NOT NULL,
	"receipt" jsonb NOT NULL,
	CONSTRAINT "commitment_snooze_receipts_commitment_id_operation_id_pk" PRIMARY KEY("commitment_id","operation_id")
);
--> statement-breakpoint
ALTER TABLE "commitment_snooze_receipts" ADD CONSTRAINT "commitment_snooze_receipts_commitment_id_commitments_id_fk" FOREIGN KEY ("commitment_id") REFERENCES "public"."commitments"("id") ON DELETE cascade ON UPDATE no action;
