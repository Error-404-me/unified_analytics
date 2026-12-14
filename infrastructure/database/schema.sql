-- =============================================================================
-- Unified Analytics Platform: REFERENCE schema (generated, do not hand-edit)
-- NOTE: this snapshot is as of migration 0000. Migration 0001 adds the
-- refresh_tokens table; see apps/api/drizzle/ for the current migrations.
--
-- This file is a read-only snapshot produced by `pg_dump --schema-only` from a
-- database built with the Drizzle migrations in apps/api/drizzle/. It exists so
-- you can read the whole schema in one place and review it in pgAdmin.
--
-- The SOURCE OF TRUTH is apps/api/src/db/schema/*.ts. Migrations are generated
-- from it. Apply changes with `npm run db:migrate`, NOT by running this file.
-- Running this file on a database that already has the tables will fail.
-- =============================================================================

--
-- PostgreSQL database dump
--

-- Dumped from database version 16.15 (Ubuntu 16.15-0ubuntu0.24.04.1)
-- Dumped by pg_dump version 16.15 (Ubuntu 16.15-0ubuntu0.24.04.1)

--
-- Name: event_type; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.event_type AS ENUM (
    'page_view',
    'screen_view',
    'click',
    'navigation',
    'app_lifecycle',
    'custom'
);

--
-- Name: project_platform; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.project_platform AS ENUM (
    'website',
    'android',
    'ios',
    'react_native'
);

--
-- Name: project_status; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.project_status AS ENUM (
    'active',
    'paused',
    'archived'
);

--
-- Name: events; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.events (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    project_id uuid NOT NULL,
    session_id uuid NOT NULL,
    visitor_id uuid NOT NULL,
    event_id character varying(64) NOT NULL,
    type public.event_type NOT NULL,
    name character varying(100) NOT NULL,
    path text,
    properties jsonb DEFAULT '{}'::jsonb NOT NULL,
    occurred_at timestamp with time zone NOT NULL,
    received_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT events_name_not_blank CHECK ((length(btrim((name)::text)) > 0)),
    CONSTRAINT events_properties_is_object CHECK ((jsonb_typeof(properties) = 'object'::text)),
    CONSTRAINT events_properties_size CHECK ((octet_length((properties)::text) <= 16384))
);

--
-- Name: project_api_keys; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.project_api_keys (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    project_id uuid NOT NULL,
    name character varying(100) NOT NULL,
    key_prefix character varying(16) NOT NULL,
    key_hash character(64) NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    last_used_at timestamp with time zone,
    expires_at timestamp with time zone,
    revoked_at timestamp with time zone,
    CONSTRAINT project_api_keys_hash_format CHECK ((key_hash ~ '^[0-9a-f]{64}$'::text))
);

--
-- Name: projects; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.projects (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name character varying(100) NOT NULL,
    slug character varying(63) NOT NULL,
    platform public.project_platform NOT NULL,
    status public.project_status DEFAULT 'active'::public.project_status NOT NULL,
    allowed_origins text[] DEFAULT '{}'::text[] NOT NULL,
    session_timeout_minutes integer DEFAULT 30 NOT NULL,
    active_window_seconds integer DEFAULT 300 NOT NULL,
    created_by uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    archived_at timestamp with time zone,
    CONSTRAINT projects_active_window_range CHECK (((active_window_seconds >= 10) AND (active_window_seconds <= 3600))),
    CONSTRAINT projects_session_timeout_range CHECK (((session_timeout_minutes >= 1) AND (session_timeout_minutes <= 1440))),
    CONSTRAINT projects_slug_format CHECK (((slug)::text ~ '^[a-z0-9]+(-[a-z0-9]+)*$'::text))
);

--
-- Name: sessions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.sessions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    project_id uuid NOT NULL,
    visitor_id uuid NOT NULL,
    started_at timestamp with time zone NOT NULL,
    last_activity_at timestamp with time zone NOT NULL,
    ended_at timestamp with time zone,
    entry_path text,
    exit_path text,
    referrer text,
    referrer_domain character varying(255),
    utm_source character varying(255),
    utm_medium character varying(255),
    utm_campaign character varying(255),
    page_view_count integer DEFAULT 0 NOT NULL,
    event_count integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT sessions_activity_after_start CHECK ((last_activity_at >= started_at)),
    CONSTRAINT sessions_counts_non_negative CHECK (((page_view_count >= 0) AND (event_count >= 0)))
);

--
-- Name: users; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.users (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    email character varying(320) NOT NULL,
    password_hash text NOT NULL,
    display_name character varying(100),
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    last_login_at timestamp with time zone
);

--
-- Name: visitors; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.visitors (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    project_id uuid NOT NULL,
    anonymous_id character varying(64) NOT NULL,
    first_seen_at timestamp with time zone DEFAULT now() NOT NULL,
    last_seen_at timestamp with time zone DEFAULT now() NOT NULL,
    device_type character varying(32),
    os character varying(64),
    os_version character varying(32),
    browser character varying(64),
    browser_version character varying(32),
    app_version character varying(32),
    language character varying(35),
    country character(2),
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT visitors_country_format CHECK (((country IS NULL) OR (country ~ '^[A-Z]{2}$'::text))),
    CONSTRAINT visitors_last_seen_after_first CHECK ((last_seen_at >= first_seen_at))
);

--
-- Name: events events_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.events
    ADD CONSTRAINT events_pkey PRIMARY KEY (id);

--
-- Name: events events_project_event_id_uq; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.events
    ADD CONSTRAINT events_project_event_id_uq UNIQUE (project_id, event_id);

--
-- Name: project_api_keys project_api_keys_hash_uq; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.project_api_keys
    ADD CONSTRAINT project_api_keys_hash_uq UNIQUE (key_hash);

--
-- Name: project_api_keys project_api_keys_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.project_api_keys
    ADD CONSTRAINT project_api_keys_pkey PRIMARY KEY (id);

--
-- Name: projects projects_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.projects
    ADD CONSTRAINT projects_pkey PRIMARY KEY (id);

--
-- Name: projects projects_slug_uq; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.projects
    ADD CONSTRAINT projects_slug_uq UNIQUE (slug);

--
-- Name: sessions sessions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sessions
    ADD CONSTRAINT sessions_pkey PRIMARY KEY (id);

--
-- Name: sessions sessions_project_visitor_id_uq; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sessions
    ADD CONSTRAINT sessions_project_visitor_id_uq UNIQUE (project_id, visitor_id, id);

--
-- Name: users users_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_pkey PRIMARY KEY (id);

--
-- Name: visitors visitors_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.visitors
    ADD CONSTRAINT visitors_pkey PRIMARY KEY (id);

--
-- Name: visitors visitors_project_anon_uq; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.visitors
    ADD CONSTRAINT visitors_project_anon_uq UNIQUE (project_id, anonymous_id);

--
-- Name: visitors visitors_project_id_uq; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.visitors
    ADD CONSTRAINT visitors_project_id_uq UNIQUE (project_id, id);

--
-- Name: events_project_name_occurred_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX events_project_name_occurred_idx ON public.events USING btree (project_id, name, occurred_at);

--
-- Name: events_project_occurred_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX events_project_occurred_idx ON public.events USING btree (project_id, occurred_at);

--
-- Name: events_project_path_occurred_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX events_project_path_occurred_idx ON public.events USING btree (project_id, path, occurred_at) WHERE (path IS NOT NULL);

--
-- Name: events_project_type_occurred_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX events_project_type_occurred_idx ON public.events USING btree (project_id, type, occurred_at);

--
-- Name: events_session_occurred_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX events_session_occurred_idx ON public.events USING btree (session_id, occurred_at);

--
-- Name: project_api_keys_project_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX project_api_keys_project_idx ON public.project_api_keys USING btree (project_id);

--
-- Name: projects_status_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX projects_status_idx ON public.projects USING btree (status);

--
-- Name: sessions_project_last_activity_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX sessions_project_last_activity_idx ON public.sessions USING btree (project_id, last_activity_at);

--
-- Name: sessions_project_started_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX sessions_project_started_idx ON public.sessions USING btree (project_id, started_at);

--
-- Name: sessions_visitor_recent_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX sessions_visitor_recent_idx ON public.sessions USING btree (project_id, visitor_id, last_activity_at DESC NULLS LAST);

--
-- Name: users_email_lower_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX users_email_lower_uq ON public.users USING btree (lower((email)::text));

--
-- Name: visitors_project_first_seen_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX visitors_project_first_seen_idx ON public.visitors USING btree (project_id, first_seen_at);

--
-- Name: visitors_project_last_seen_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX visitors_project_last_seen_idx ON public.visitors USING btree (project_id, last_seen_at);

--
-- Name: events events_project_id_projects_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.events
    ADD CONSTRAINT events_project_id_projects_id_fk FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;

--
-- Name: events events_session_same_project_visitor_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.events
    ADD CONSTRAINT events_session_same_project_visitor_fk FOREIGN KEY (project_id, visitor_id, session_id) REFERENCES public.sessions(project_id, visitor_id, id) ON DELETE CASCADE;

--
-- Name: project_api_keys project_api_keys_project_id_projects_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.project_api_keys
    ADD CONSTRAINT project_api_keys_project_id_projects_id_fk FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;

--
-- Name: projects projects_created_by_users_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.projects
    ADD CONSTRAINT projects_created_by_users_id_fk FOREIGN KEY (created_by) REFERENCES public.users(id) ON DELETE SET NULL;

--
-- Name: sessions sessions_project_id_projects_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sessions
    ADD CONSTRAINT sessions_project_id_projects_id_fk FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;

--
-- Name: sessions sessions_visitor_same_project_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sessions
    ADD CONSTRAINT sessions_visitor_same_project_fk FOREIGN KEY (project_id, visitor_id) REFERENCES public.visitors(project_id, id) ON DELETE CASCADE;

--
-- Name: visitors visitors_project_id_projects_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.visitors
    ADD CONSTRAINT visitors_project_id_projects_id_fk FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;

--
-- PostgreSQL database dump complete
--

