ALTER TABLE "commitments" ADD COLUMN "person_contact_id" uuid;--> statement-breakpoint
ALTER TABLE "commitments" ADD CONSTRAINT "commitments_person_contact_id_contacts_id_fk" FOREIGN KEY ("person_contact_id") REFERENCES "public"."contacts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "commitments_agent_person_idx" ON "commitments" USING btree ("agent_id","person_contact_id","updated_at") WHERE "commitments"."person_contact_id" IS NOT NULL;
