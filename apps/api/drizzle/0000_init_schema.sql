CREATE TYPE "public"."event_type" AS ENUM('page_view', 'screen_view', 'click', 'navigation', 'app_lifecycle', 'custom');--> statement-breakpoint
CREATE TYPE "public"."project_platform" AS ENUM('website', 'android', 'ios', 'react_native');--> statement-breakpoint
CREATE TYPE "public"."project_status" AS ENUM('active', 'paused', 'archived');--> statement-breakpoint
CREATE TABLE "users" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"email" varchar(320) NOT NULL,
	"password_hash" text NOT NULL,
	"display_name" varchar(100),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_login_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "projects" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" varchar(100) NOT NULL,
	"slug" varchar(63) NOT NULL,
	"platform" "project_platform" NOT NULL,
	"status" "project_status" DEFAULT 'active' NOT NULL,
	"allowed_origins" text[] DEFAULT '{}'::text[] NOT NULL,
	"session_timeout_minutes" integer DEFAULT 30 NOT NULL,
	"active_window_seconds" integer DEFAULT 300 NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"archived_at" timestamp with time zone,
	CONSTRAINT "projects_slug_uq" UNIQUE("slug"),
	CONSTRAINT "projects_slug_format" CHECK ("projects"."slug" ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
	CONSTRAINT "projects_session_timeout_range" CHECK ("projects"."session_timeout_minutes" BETWEEN 1 AND 1440),
	CONSTRAINT "projects_active_window_range" CHECK ("projects"."active_window_seconds" BETWEEN 10 AND 3600)
);
--> statement-breakpoint
CREATE TABLE "project_api_keys" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"name" varchar(100) NOT NULL,
	"key_prefix" varchar(16) NOT NULL,
	"key_hash" char(64) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_at" timestamp with time zone,
	"expires_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "project_api_keys_hash_uq" UNIQUE("key_hash"),
	CONSTRAINT "project_api_keys_hash_format" CHECK ("project_api_keys"."key_hash" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "visitors" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"anonymous_id" varchar(64) NOT NULL,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"device_type" varchar(32),
	"os" varchar(64),
	"os_version" varchar(32),
	"browser" varchar(64),
	"browser_version" varchar(32),
	"app_version" varchar(32),
	"language" varchar(35),
	"country" char(2),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "visitors_project_anon_uq" UNIQUE("project_id","anonymous_id"),
	CONSTRAINT "visitors_project_id_uq" UNIQUE("project_id","id"),
	CONSTRAINT "visitors_country_format" CHECK ("visitors"."country" IS NULL OR "visitors"."country" ~ '^[A-Z]{2}$'),
	CONSTRAINT "visitors_last_seen_after_first" CHECK ("visitors"."last_seen_at" >= "visitors"."first_seen_at")
);
--> statement-breakpoint
CREATE TABLE "sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"visitor_id" uuid NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"last_activity_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone,
	"entry_path" text,
	"exit_path" text,
	"referrer" text,
	"referrer_domain" varchar(255),
	"utm_source" varchar(255),
	"utm_medium" varchar(255),
	"utm_campaign" varchar(255),
	"page_view_count" integer DEFAULT 0 NOT NULL,
	"event_count" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sessions_project_visitor_id_uq" UNIQUE("project_id","visitor_id","id"),
	CONSTRAINT "sessions_activity_after_start" CHECK ("sessions"."last_activity_at" >= "sessions"."started_at"),
	CONSTRAINT "sessions_counts_non_negative" CHECK ("sessions"."page_view_count" >= 0 AND "sessions"."event_count" >= 0)
);
--> statement-breakpoint
CREATE TABLE "events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"session_id" uuid NOT NULL,
	"visitor_id" uuid NOT NULL,
	"event_id" varchar(64) NOT NULL,
	"type" "event_type" NOT NULL,
	"name" varchar(100) NOT NULL,
	"path" text,
	"properties" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "events_project_event_id_uq" UNIQUE("project_id","event_id"),
	CONSTRAINT "events_name_not_blank" CHECK (length(btrim("events"."name")) > 0),
	CONSTRAINT "events_properties_is_object" CHECK (jsonb_typeof("events"."properties") = 'object'),
	CONSTRAINT "events_properties_size" CHECK (octet_length("events"."properties"::text) <= 16384)
);
--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_api_keys" ADD CONSTRAINT "project_api_keys_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "visitors" ADD CONSTRAINT "visitors_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_visitor_same_project_fk" FOREIGN KEY ("project_id","visitor_id") REFERENCES "public"."visitors"("project_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "events_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "events_session_same_project_visitor_fk" FOREIGN KEY ("project_id","visitor_id","session_id") REFERENCES "public"."sessions"("project_id","visitor_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "users_email_lower_uq" ON "users" USING btree (lower("email"));--> statement-breakpoint
CREATE INDEX "projects_status_idx" ON "projects" USING btree ("status");--> statement-breakpoint
CREATE INDEX "project_api_keys_project_idx" ON "project_api_keys" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "visitors_project_first_seen_idx" ON "visitors" USING btree ("project_id","first_seen_at");--> statement-breakpoint
CREATE INDEX "visitors_project_last_seen_idx" ON "visitors" USING btree ("project_id","last_seen_at");--> statement-breakpoint
CREATE INDEX "sessions_project_started_idx" ON "sessions" USING btree ("project_id","started_at");--> statement-breakpoint
CREATE INDEX "sessions_project_last_activity_idx" ON "sessions" USING btree ("project_id","last_activity_at");--> statement-breakpoint
CREATE INDEX "sessions_visitor_recent_idx" ON "sessions" USING btree ("project_id","visitor_id","last_activity_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "events_project_occurred_idx" ON "events" USING btree ("project_id","occurred_at");--> statement-breakpoint
CREATE INDEX "events_project_type_occurred_idx" ON "events" USING btree ("project_id","type","occurred_at");--> statement-breakpoint
CREATE INDEX "events_project_name_occurred_idx" ON "events" USING btree ("project_id","name","occurred_at");--> statement-breakpoint
CREATE INDEX "events_session_occurred_idx" ON "events" USING btree ("session_id","occurred_at");--> statement-breakpoint
CREATE INDEX "events_project_path_occurred_idx" ON "events" USING btree ("project_id","path","occurred_at") WHERE "events"."path" IS NOT NULL;