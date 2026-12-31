CREATE TABLE "ereader_devices" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer NOT NULL,
	"name" varchar(100) NOT NULL,
	"token_hash" varchar(64) NOT NULL,
	"user_agent_hint" varchar(120),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_at" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "ereader_devices_token_hash_unique" UNIQUE("token_hash"),
	CONSTRAINT "ereader_devices_expires_after_created_chk" CHECK ("ereader_devices"."expires_at" > "ereader_devices"."created_at")
);
--> statement-breakpoint
CREATE TABLE "ereader_pairing_codes" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_code" varchar(16) NOT NULL,
	"device_secret_hash" varchar(64) NOT NULL,
	"status" varchar(16) DEFAULT 'pending' NOT NULL,
	"user_id" integer,
	"device_name" varchar(100),
	"user_agent_hint" varchar(120),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"approved_at" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "ereader_pairing_codes_user_code_unique" UNIQUE("user_code"),
	CONSTRAINT "ereader_pairing_codes_device_secret_hash_unique" UNIQUE("device_secret_hash"),
	CONSTRAINT "ereader_pairing_codes_status_chk" CHECK ("ereader_pairing_codes"."status" in ('pending', 'approved', 'denied')),
	CONSTRAINT "ereader_pairing_codes_expires_after_created_chk" CHECK ("ereader_pairing_codes"."expires_at" > "ereader_pairing_codes"."created_at")
);
--> statement-breakpoint
ALTER TABLE "ereader_devices" ADD CONSTRAINT "ereader_devices_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ereader_pairing_codes" ADD CONSTRAINT "ereader_pairing_codes_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ereader_devices_user_active_idx" ON "ereader_devices" USING btree ("user_id") WHERE "ereader_devices"."revoked_at" is null;--> statement-breakpoint
CREATE INDEX "ereader_devices_expires_at_idx" ON "ereader_devices" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "ereader_pairing_codes_expires_at_idx" ON "ereader_pairing_codes" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "ereader_pairing_codes_user_id_idx" ON "ereader_pairing_codes" USING btree ("user_id");