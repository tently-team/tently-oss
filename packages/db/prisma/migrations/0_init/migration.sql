-- Tently baseline schema.
--
-- The whole database in one migration: tables, indexes, the pgvector extension, the
-- RLS policies (ENABLE + FORCE on every tenant table), the SECURITY DEFINER functions
-- that run before a tenant scope exists, and the grants for the app role. Later
-- changes are new migrations next to this one (see CLAUDE.md, "Migration workflow").
--
-- Two roles. Migrations run as the OWNER (a superuser that bypasses RLS by design;
-- DATABASE_URL_OWNER). The application connects as `tently_app`: NOSUPERUSER,
-- NOBYPASSRLS, DML only, so RLS is enforced against it and a query that forgets its
-- `org_id` filter fails closed. Policies read the tenant from app_current_org_id(),
-- which reads the transaction-local `app.current_org_id` setting that
-- withOrgScope() sets. Unset → NULL → zero rows.
--
-- The role is created with a development password. Deployments set their own:
-- the migrate script does it from APP_DB_PASSWORD (selfhost/compose.yml), or run
-- ALTER ROLE tently_app PASSWORD '…' yourself.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'tently_app') THEN
    CREATE ROLE tently_app LOGIN PASSWORD 'tently_app' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
END
$$;

-- pg-boss (the job queue) shares DATABASE_URL and connects as `tently_app`. On first
-- start it runs `CREATE SCHEMA pgboss` and then owns its job tables inside it, which
-- needs CREATE on the database. That schema holds no tenant data, and the role gains
-- no rights on tenant tables, so isolation is unchanged. `GRANT ... ON DATABASE`
-- needs a literal name, so resolve the current database (`tently` self-hosted,
-- `postgres` on Supabase and similar) through dynamic SQL.
DO $$
BEGIN
  EXECUTE format('GRANT CREATE ON DATABASE %I TO tently_app', current_database());
END
$$;

--
-- PostgreSQL database dump
--

SET check_function_bodies = false;

--
-- Name: vector; Type: EXTENSION; Schema: -; Owner: -
--

CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public;

--
-- Name: memberships; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.memberships (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    org_id uuid NOT NULL,
    github_user_id bigint NOT NULL,
    github_login text NOT NULL,
    role text DEFAULT 'member'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.memberships FORCE ROW LEVEL SECURITY;

--
-- Name: accept_invite(text, bigint, text, text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.accept_invite(p_token text, p_github_user_id bigint, p_github_login text, p_accepter_email text) RETURNS SETOF public.memberships
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
  DECLARE
    v_invite "invites";
    v_membership "memberships";
  BEGIN
    SELECT * INTO v_invite FROM "invites" WHERE "token" = p_token FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'invite not found'; END IF;
    IF v_invite."status" <> 'pending' THEN RAISE EXCEPTION 'invite not pending'; END IF;
    IF v_invite."expires_at" IS NOT NULL AND v_invite."expires_at" < now() THEN
      RAISE EXCEPTION 'invite expired';
    END IF;

    -- Email invites are address-targeted: the token was only ever sent to
    -- `invited_email`, so acceptance must come from an account that owns that
    -- verified address. Reject a mismatch (or an accepter with no verified email
    -- to compare) — those users can be invited via a shareable link instead.
    -- Links remain bearer-token: a link is shared deliberately and honours max_uses.
    IF v_invite."kind" = 'email' THEN
      IF p_accepter_email IS NULL
         OR v_invite."invited_email" IS NULL
         OR lower(p_accepter_email) <> lower(v_invite."invited_email") THEN
        RAISE EXCEPTION 'invite email mismatch';
      END IF;
    ELSIF v_invite."kind" = 'link' AND v_invite."max_uses" IS NOT NULL
       AND v_invite."used_count" >= v_invite."max_uses" THEN
      RAISE EXCEPTION 'invite exhausted';
    END IF;

    -- Upsert the membership. Re-accepting when already a member refreshes the
    -- login but DELIBERATELY does NOT change an existing role — an invite must
    -- never silently escalate (or demote) a current member. Role changes go
    -- through the explicit updateRole path.
    INSERT INTO "memberships" ("org_id", "github_user_id", "github_login", "role")
      VALUES (v_invite."org_id", p_github_user_id, p_github_login, v_invite."role")
      ON CONFLICT ("org_id", "github_user_id")
      DO UPDATE SET "github_login" = EXCLUDED."github_login"
      RETURNING * INTO v_membership;

    IF v_invite."kind" = 'email' THEN
      UPDATE "invites" SET "status" = 'accepted' WHERE "id" = v_invite."id";
    ELSE
      UPDATE "invites" SET "used_count" = "used_count" + 1 WHERE "id" = v_invite."id";
    END IF;

    RETURN NEXT v_membership;
  END;
  $$;

--
-- Name: api_keys; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.api_keys (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    org_id uuid NOT NULL,
    name text NOT NULL,
    prefix text NOT NULL,
    hashed_key text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    last_used_at timestamp with time zone,
    revoked_at timestamp with time zone,
    created_by_github_user_id bigint,
    created_by_login text
);

ALTER TABLE ONLY public.api_keys FORCE ROW LEVEL SECURITY;

--
-- Name: api_key_by_hash(text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.api_key_by_hash(p_hashed_key text) RETURNS SETOF public.api_keys
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
    SELECT k.* FROM "api_keys" k
    WHERE k."hashed_key" = p_hashed_key
      AND k."revoked_at" IS NULL
      AND (
        k."created_by_github_user_id" IS NULL
        OR EXISTS (
          SELECT 1 FROM "memberships" m
          WHERE m."org_id" = k."org_id"
            AND m."github_user_id" = k."created_by_github_user_id"
        )
      )
  $$;

--
-- Name: app_current_org_id(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.app_current_org_id() RETURNS uuid
    LANGUAGE sql STABLE
    AS $$ SELECT NULLIF(current_setting('app.current_org_id', true), '')::uuid $$;

--
-- Name: orgs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.orgs (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    github_login text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by_github_user_id bigint
);

ALTER TABLE ONLY public.orgs FORCE ROW LEVEL SECURITY;

--
-- Name: create_org(text, text, bigint); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.create_org(p_name text, p_github_login text, p_created_by bigint) RETURNS SETOF public.orgs
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
    INSERT INTO "orgs" ("name", "github_login", "created_by_github_user_id")
    VALUES (p_name, p_github_login, p_created_by)
    RETURNING *
  $$;

--
-- Name: decline_invite(text, text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.decline_invite(p_token text, p_email text) RETURNS TABLE(org_id uuid)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
  UPDATE "invites"
  SET "status" = 'declined'
  WHERE "token" = p_token
    AND "kind" = 'email'
    AND "status" = 'pending'
    AND lower("invited_email") = lower(p_email)
  RETURNING "org_id"
$$;

--
-- Name: invites; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.invites (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    org_id uuid NOT NULL,
    role text NOT NULL,
    kind text NOT NULL,
    invited_email text,
    token text NOT NULL,
    invited_by_github_user_id bigint NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    max_uses integer,
    used_count integer DEFAULT 0 NOT NULL,
    expires_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT invites_email_has_address CHECK (((kind <> 'email'::text) OR (invited_email IS NOT NULL))),
    CONSTRAINT invites_link_bounded CHECK (((kind <> 'link'::text) OR (expires_at IS NOT NULL) OR (max_uses IS NOT NULL))),
    CONSTRAINT invites_role_not_owner CHECK ((role <> 'owner'::text))
);

ALTER TABLE ONLY public.invites FORCE ROW LEVEL SECURITY;

--
-- Name: invite_by_token(text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.invite_by_token(p_token text) RETURNS SETOF public.invites
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'public'
    AS $$ SELECT * FROM "invites" WHERE "token" = p_token $$;

--
-- Name: invites_for_email(text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.invites_for_email(p_email text) RETURNS TABLE(token text, role text, org_id uuid, org_name text, invited_by_github_user_id bigint, expires_at timestamp with time zone, created_at timestamp with time zone)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
    SELECT i."token", i."role", o."id", o."name",
           i."invited_by_github_user_id", i."expires_at", i."created_at"
    FROM "invites" i JOIN "orgs" o ON o."id" = i."org_id"
    WHERE i."kind" = 'email'
      AND lower(i."invited_email") = lower(p_email)
      AND i."status" = 'pending'
      AND (i."expires_at" IS NULL OR i."expires_at" > now())
    ORDER BY i."created_at" DESC
  $$;

--
-- Name: membership_for_user(uuid, bigint); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.membership_for_user(p_org_id uuid, p_github_user_id bigint) RETURNS SETOF public.memberships
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'public'
    AS $$ SELECT * FROM "memberships" WHERE "org_id" = p_org_id AND "github_user_id" = p_github_user_id $$;

--
-- Name: org_by_github_login(text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.org_by_github_login(p_login text) RETURNS SETOF public.orgs
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'public'
    AS $$ SELECT * FROM "orgs" WHERE "github_login" = p_login $$;

--
-- Name: org_by_id(uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.org_by_id(p_id uuid) RETURNS SETOF public.orgs
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'public'
    AS $$ SELECT * FROM "orgs" WHERE "id" = p_id $$;

--
-- Name: org_for_installation(bigint); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.org_for_installation(p_installation_id bigint) RETURNS uuid
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
    SELECT CASE WHEN count(DISTINCT "org_id") = 1 THEN (array_agg(DISTINCT "org_id"))[1] END
    FROM "repos"
    WHERE "installation_id" = p_installation_id
  $$;

--
-- Name: repos; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.repos (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    org_id uuid NOT NULL,
    github_repo_id bigint NOT NULL,
    full_name text NOT NULL,
    default_branch text DEFAULT 'main'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    installation_id bigint,
    pr_mining_limit integer DEFAULT 100 NOT NULL,
    review_branch_mode text DEFAULT 'default_only'::text NOT NULL,
    review_branch_patterns text[] DEFAULT '{}'::text[] NOT NULL,
    review_trigger_mode text DEFAULT 'on_open_and_commit'::text NOT NULL,
    review_check_mode text DEFAULT 'advisory'::text NOT NULL,
    services jsonb DEFAULT '[]'::jsonb NOT NULL,
    review_dependency_prs boolean DEFAULT false NOT NULL,
    enabled boolean DEFAULT true NOT NULL,
    decided_at timestamp(6) with time zone
);

ALTER TABLE ONLY public.repos FORCE ROW LEVEL SECURITY;

--
-- Name: repo_by_github_id(bigint); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.repo_by_github_id(p_github_repo_id bigint) RETURNS SETOF public.repos
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'public'
    AS $$ SELECT * FROM "repos" WHERE "github_repo_id" = p_github_repo_id $$;

--
-- Name: repo_by_installation(bigint, text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.repo_by_installation(p_installation_id bigint, p_full_name text) RETURNS SETOF public.repos
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'public'
    AS $$ SELECT * FROM "repos" WHERE "installation_id" = p_installation_id AND "full_name" = p_full_name $$;

--
-- Name: workspaces_for_user(bigint); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.workspaces_for_user(p_github_user_id bigint) RETURNS TABLE(org_id uuid, org_name text, org_github_login text, org_created_at timestamp with time zone, role text)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
    SELECT o."id", o."name", o."github_login", o."created_at", m."role"
    FROM "memberships" m JOIN "orgs" o ON o."id" = m."org_id"
    WHERE m."github_user_id" = p_github_user_id
    ORDER BY o."created_at"
  $$;

--
-- Name: audit_events; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.audit_events (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    org_id uuid NOT NULL,
    actor_github_user_id bigint,
    actor_login text,
    action text NOT NULL,
    subject_type text NOT NULL,
    subject_id text,
    subject_label text,
    data jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_at timestamp(6) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    CONSTRAINT audit_events_action_shape CHECK (((action ~ '^[a-z_]+\.[a-z_]+$'::text) AND (length(action) <= 64))),
    CONSTRAINT audit_events_data_size CHECK ((pg_column_size(data) <= 8192)),
    CONSTRAINT audit_events_subject_type_shape CHECK (((subject_type ~ '^[a-z_]+$'::text) AND (length(subject_type) <= 32)))
);

ALTER TABLE ONLY public.audit_events FORCE ROW LEVEL SECURITY;

--
-- Name: decisions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.decisions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    org_id uuid NOT NULL,
    repo_id uuid NOT NULL,
    title text NOT NULL,
    rationale text DEFAULT ''::text NOT NULL,
    tier text NOT NULL,
    status text NOT NULL,
    enforcement text DEFAULT 'ADVISORY'::text NOT NULL,
    scope jsonb NOT NULL,
    exemplars jsonb DEFAULT '[]'::jsonb NOT NULL,
    provenance jsonb DEFAULT '[]'::jsonb NOT NULL,
    signals jsonb NOT NULL,
    include_paths text[] DEFAULT '{}'::text[] NOT NULL,
    exclude_paths text[] DEFAULT '{}'::text[] NOT NULL,
    embedding public.vector(1536),
    version integer DEFAULT 1 NOT NULL,
    supersedes_id uuid,
    superseded_by_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.decisions FORCE ROW LEVEL SECURITY;

--
-- Name: finding_feedback; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.finding_feedback (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    org_id uuid NOT NULL,
    finding_id uuid NOT NULL,
    signal text NOT NULL,
    actor text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.finding_feedback FORCE ROW LEVEL SECURITY;

--
-- Name: findings; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.findings (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    org_id uuid NOT NULL,
    repo_id uuid NOT NULL,
    pr_number integer NOT NULL,
    commit_sha text NOT NULL,
    category text NOT NULL,
    severity text NOT NULL,
    confidence double precision NOT NULL,
    title text NOT NULL,
    body text NOT NULL,
    location jsonb NOT NULL,
    decision_id uuid,
    impacted_symbol_uids text[] DEFAULT '{}'::text[] NOT NULL,
    github_comment_id text,
    state text DEFAULT 'POSTED'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    author text,
    pr_title text,
    evidence jsonb DEFAULT '[]'::jsonb NOT NULL,
    fingerprint text NOT NULL
);

ALTER TABLE ONLY public.findings FORCE ROW LEVEL SECURITY;

--
-- Name: org_llm_keys; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.org_llm_keys (
    org_id uuid NOT NULL,
    provider text DEFAULT 'openrouter'::text NOT NULL,
    encrypted_key text NOT NULL,
    key_last_four text NOT NULL,
    created_by_github_user_id bigint NOT NULL,
    created_at timestamp(6) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    updated_at timestamp(6) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

ALTER TABLE ONLY public.org_llm_keys FORCE ROW LEVEL SECURITY;

--
-- Name: org_repo_defaults; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.org_repo_defaults (
    org_id uuid NOT NULL,
    new_repo_enabled boolean DEFAULT false NOT NULL,
    review_trigger_mode text DEFAULT 'on_open_and_commit'::text NOT NULL,
    review_check_mode text DEFAULT 'advisory'::text NOT NULL,
    review_branch_mode text DEFAULT 'default_only'::text NOT NULL,
    review_branch_patterns text[] DEFAULT ARRAY[]::text[],
    review_dependency_prs boolean DEFAULT false NOT NULL,
    pr_mining_limit integer DEFAULT 100 NOT NULL,
    updated_at timestamp(6) with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    CONSTRAINT org_repo_defaults_custom_needs_patterns CHECK (((review_branch_mode <> 'custom'::text) OR (cardinality(review_branch_patterns) > 0))),
    CONSTRAINT org_repo_defaults_pr_mining_limit_range CHECK (((pr_mining_limit >= 1) AND (pr_mining_limit <= 1000)))
);

ALTER TABLE ONLY public.org_repo_defaults FORCE ROW LEVEL SECURITY;

--
-- Name: repo_index_state; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.repo_index_state (
    org_id uuid NOT NULL,
    repo_id uuid NOT NULL,
    status text DEFAULT 'PENDING'::text NOT NULL,
    last_indexed_sha text,
    pr_mining_cursor integer,
    error text,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    progress jsonb
);

ALTER TABLE ONLY public.repo_index_state FORCE ROW LEVEL SECURITY;

--
-- Name: review_runs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.review_runs (
    id uuid NOT NULL,
    org_id uuid NOT NULL,
    repo_id uuid NOT NULL,
    github_repo_id bigint NOT NULL,
    repo_full_name text NOT NULL,
    pr_number integer NOT NULL,
    head_sha text NOT NULL,
    pr_title text,
    pr_author text,
    status text NOT NULL,
    requested_at timestamp(6) with time zone,
    started_at timestamp(6) with time zone NOT NULL,
    finished_at timestamp(6) with time zone NOT NULL,
    findings_count integer,
    llm_calls integer,
    input_tokens bigint,
    output_tokens bigint,
    cached_input_tokens bigint,
    model_cost_micros bigint,
    sandbox_seconds integer,
    sandbox_cost_micros bigint,
    key_source text,
    error text,
    org_model_cost_micros bigint,
    CONSTRAINT review_runs_error_length CHECK (((error IS NULL) OR (length(error) <= 8000))),
    CONSTRAINT review_runs_key_source_check CHECK (((key_source IS NULL) OR (key_source = ANY (ARRAY['platform'::text, 'org'::text, 'mixed'::text])))),
    CONSTRAINT review_runs_org_model_cost_check CHECK (((org_model_cost_micros IS NULL) OR (org_model_cost_micros >= 0))),
    CONSTRAINT review_runs_status_check CHECK ((status = ANY (ARRAY['completed'::text, 'failed'::text, 'interrupted'::text])))
);

ALTER TABLE ONLY public.review_runs FORCE ROW LEVEL SECURITY;

--
-- Name: session; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.session (
    sid character varying NOT NULL,
    sess json NOT NULL,
    expire timestamp(6) without time zone NOT NULL
);

--
-- Name: users; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.users (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    org_id uuid NOT NULL,
    github_user_id bigint NOT NULL,
    github_login text NOT NULL,
    email text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    name text,
    company text,
    location text
);

ALTER TABLE ONLY public.users FORCE ROW LEVEL SECURITY;

--
-- Name: webhook_deliveries; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.webhook_deliveries (
    delivery_id text NOT NULL,
    received_at timestamp with time zone DEFAULT now() NOT NULL
);

--
-- Name: api_keys api_keys_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.api_keys
    ADD CONSTRAINT api_keys_pkey PRIMARY KEY (id);

--
-- Name: audit_events audit_events_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.audit_events
    ADD CONSTRAINT audit_events_pkey PRIMARY KEY (id);

--
-- Name: decisions decisions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.decisions
    ADD CONSTRAINT decisions_pkey PRIMARY KEY (id);

--
-- Name: finding_feedback finding_feedback_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.finding_feedback
    ADD CONSTRAINT finding_feedback_pkey PRIMARY KEY (id);

--
-- Name: findings findings_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.findings
    ADD CONSTRAINT findings_pkey PRIMARY KEY (id);

--
-- Name: invites invites_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.invites
    ADD CONSTRAINT invites_pkey PRIMARY KEY (id);

--
-- Name: memberships memberships_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.memberships
    ADD CONSTRAINT memberships_pkey PRIMARY KEY (id);

--
-- Name: org_llm_keys org_llm_keys_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.org_llm_keys
    ADD CONSTRAINT org_llm_keys_pkey PRIMARY KEY (org_id);

--
-- Name: org_repo_defaults org_repo_defaults_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.org_repo_defaults
    ADD CONSTRAINT org_repo_defaults_pkey PRIMARY KEY (org_id);

--
-- Name: orgs orgs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.orgs
    ADD CONSTRAINT orgs_pkey PRIMARY KEY (id);

--
-- Name: repo_index_state repo_index_state_org_id_repo_id_pk; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.repo_index_state
    ADD CONSTRAINT repo_index_state_org_id_repo_id_pk PRIMARY KEY (org_id, repo_id);

--
-- Name: repos repos_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.repos
    ADD CONSTRAINT repos_pkey PRIMARY KEY (id);

--
-- Name: review_runs review_runs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.review_runs
    ADD CONSTRAINT review_runs_pkey PRIMARY KEY (id);

--
-- Name: session session_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.session
    ADD CONSTRAINT session_pkey PRIMARY KEY (sid);

--
-- Name: users users_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_pkey PRIMARY KEY (id);

--
-- Name: webhook_deliveries webhook_deliveries_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.webhook_deliveries
    ADD CONSTRAINT webhook_deliveries_pkey PRIMARY KEY (delivery_id);

--
-- Name: IDX_session_expire; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "IDX_session_expire" ON public.session USING btree (expire);

--
-- Name: api_keys_hashed_key_key; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX api_keys_hashed_key_key ON public.api_keys USING btree (hashed_key);

--
-- Name: api_keys_org_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX api_keys_org_id_idx ON public.api_keys USING btree (org_id);

--
-- Name: audit_events_org_created_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX audit_events_org_created_idx ON public.audit_events USING btree (org_id, created_at DESC, id DESC);

--
-- Name: audit_events_org_subject_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX audit_events_org_subject_idx ON public.audit_events USING btree (org_id, subject_type, subject_id, created_at DESC);

--
-- Name: decisions_embedding_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX decisions_embedding_idx ON public.decisions USING hnsw (embedding public.vector_cosine_ops) WITH (m='16', ef_construction='64');

--
-- Name: decisions_org_repo_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX decisions_org_repo_idx ON public.decisions USING btree (org_id, repo_id);

--
-- Name: decisions_repo_status_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX decisions_repo_status_idx ON public.decisions USING btree (repo_id, status);

--
-- Name: decisions_repo_updated_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX decisions_repo_updated_idx ON public.decisions USING btree (repo_id, updated_at);

--
-- Name: finding_feedback_finding_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX finding_feedback_finding_idx ON public.finding_feedback USING btree (finding_id);

--
-- Name: findings_decision_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX findings_decision_idx ON public.findings USING btree (decision_id);

--
-- Name: findings_natural_key_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX findings_natural_key_idx ON public.findings USING btree (org_id, repo_id, pr_number, commit_sha, fingerprint);

--
-- Name: findings_org_created_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX findings_org_created_idx ON public.findings USING btree (org_id, created_at);

--
-- Name: findings_org_repo_pr_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX findings_org_repo_pr_idx ON public.findings USING btree (org_id, repo_id, pr_number);

--
-- Name: findings_repo_state_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX findings_repo_state_idx ON public.findings USING btree (repo_id, state);

--
-- Name: invites_org_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX invites_org_id_idx ON public.invites USING btree (org_id);

--
-- Name: invites_token_key; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX invites_token_key ON public.invites USING btree (token);

--
-- Name: memberships_github_user_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX memberships_github_user_idx ON public.memberships USING btree (github_user_id);

--
-- Name: memberships_org_github_user_key; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX memberships_org_github_user_key ON public.memberships USING btree (org_id, github_user_id);

--
-- Name: memberships_org_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX memberships_org_id_idx ON public.memberships USING btree (org_id);

--
-- Name: orgs_created_by_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX orgs_created_by_idx ON public.orgs USING btree (created_by_github_user_id);

--
-- Name: orgs_github_login_key; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX orgs_github_login_key ON public.orgs USING btree (github_login);

--
-- Name: repos_github_repo_key; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX repos_github_repo_key ON public.repos USING btree (github_repo_id);

--
-- Name: repos_org_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX repos_org_id_idx ON public.repos USING btree (org_id);

--
-- Name: review_runs_org_repo_pr_started_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX review_runs_org_repo_pr_started_idx ON public.review_runs USING btree (org_id, repo_id, pr_number, started_at DESC, id DESC);

--
-- Name: review_runs_org_started_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX review_runs_org_started_idx ON public.review_runs USING btree (org_id, started_at DESC, id, status, repo_id, pr_number, requested_at, finished_at, model_cost_micros, sandbox_cost_micros);

--
-- Name: users_org_github_user_key; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX users_org_github_user_key ON public.users USING btree (org_id, github_user_id);

--
-- Name: users_org_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX users_org_id_idx ON public.users USING btree (org_id);

--
-- Name: api_keys api_keys_org_id_orgs_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.api_keys
    ADD CONSTRAINT api_keys_org_id_orgs_id_fk FOREIGN KEY (org_id) REFERENCES public.orgs(id) ON DELETE CASCADE;

--
-- Name: audit_events audit_events_org_id_orgs_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.audit_events
    ADD CONSTRAINT audit_events_org_id_orgs_id_fk FOREIGN KEY (org_id) REFERENCES public.orgs(id) ON DELETE CASCADE;

--
-- Name: decisions decisions_org_id_orgs_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.decisions
    ADD CONSTRAINT decisions_org_id_orgs_id_fk FOREIGN KEY (org_id) REFERENCES public.orgs(id) ON DELETE CASCADE;

--
-- Name: decisions decisions_repo_id_repos_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.decisions
    ADD CONSTRAINT decisions_repo_id_repos_id_fk FOREIGN KEY (repo_id) REFERENCES public.repos(id) ON DELETE CASCADE;

--
-- Name: finding_feedback finding_feedback_finding_id_findings_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.finding_feedback
    ADD CONSTRAINT finding_feedback_finding_id_findings_id_fk FOREIGN KEY (finding_id) REFERENCES public.findings(id) ON DELETE CASCADE;

--
-- Name: finding_feedback finding_feedback_org_id_orgs_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.finding_feedback
    ADD CONSTRAINT finding_feedback_org_id_orgs_id_fk FOREIGN KEY (org_id) REFERENCES public.orgs(id) ON DELETE CASCADE;

--
-- Name: findings findings_decision_id_decisions_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.findings
    ADD CONSTRAINT findings_decision_id_decisions_id_fk FOREIGN KEY (decision_id) REFERENCES public.decisions(id) ON DELETE SET NULL;

--
-- Name: findings findings_org_id_orgs_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.findings
    ADD CONSTRAINT findings_org_id_orgs_id_fk FOREIGN KEY (org_id) REFERENCES public.orgs(id) ON DELETE CASCADE;

--
-- Name: findings findings_repo_id_repos_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.findings
    ADD CONSTRAINT findings_repo_id_repos_id_fk FOREIGN KEY (repo_id) REFERENCES public.repos(id) ON DELETE CASCADE;

--
-- Name: invites invites_org_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.invites
    ADD CONSTRAINT invites_org_id_fkey FOREIGN KEY (org_id) REFERENCES public.orgs(id) ON DELETE CASCADE;

--
-- Name: memberships memberships_org_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.memberships
    ADD CONSTRAINT memberships_org_id_fkey FOREIGN KEY (org_id) REFERENCES public.orgs(id) ON DELETE CASCADE;

--
-- Name: org_llm_keys org_llm_keys_org_id_orgs_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.org_llm_keys
    ADD CONSTRAINT org_llm_keys_org_id_orgs_id_fk FOREIGN KEY (org_id) REFERENCES public.orgs(id) ON DELETE CASCADE;

--
-- Name: org_repo_defaults org_repo_defaults_org_id_orgs_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.org_repo_defaults
    ADD CONSTRAINT org_repo_defaults_org_id_orgs_id_fk FOREIGN KEY (org_id) REFERENCES public.orgs(id) ON DELETE CASCADE;

--
-- Name: repo_index_state repo_index_state_org_id_orgs_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.repo_index_state
    ADD CONSTRAINT repo_index_state_org_id_orgs_id_fk FOREIGN KEY (org_id) REFERENCES public.orgs(id) ON DELETE CASCADE;

--
-- Name: repo_index_state repo_index_state_repo_id_repos_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.repo_index_state
    ADD CONSTRAINT repo_index_state_repo_id_repos_id_fk FOREIGN KEY (repo_id) REFERENCES public.repos(id) ON DELETE CASCADE;

--
-- Name: repos repos_org_id_orgs_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.repos
    ADD CONSTRAINT repos_org_id_orgs_id_fk FOREIGN KEY (org_id) REFERENCES public.orgs(id) ON DELETE CASCADE;

--
-- Name: review_runs review_runs_org_id_orgs_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.review_runs
    ADD CONSTRAINT review_runs_org_id_orgs_id_fk FOREIGN KEY (org_id) REFERENCES public.orgs(id) ON DELETE CASCADE;

--
-- Name: users users_org_id_orgs_id_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_org_id_orgs_id_fk FOREIGN KEY (org_id) REFERENCES public.orgs(id) ON DELETE CASCADE;

--
-- Name: api_keys; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.api_keys ENABLE ROW LEVEL SECURITY;

--
-- Name: api_keys api_keys_tenant_isolation; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY api_keys_tenant_isolation ON public.api_keys USING ((org_id = public.app_current_org_id())) WITH CHECK ((org_id = public.app_current_org_id()));

--
-- Name: audit_events; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.audit_events ENABLE ROW LEVEL SECURITY;

--
-- Name: audit_events audit_events_tenant_isolation; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY audit_events_tenant_isolation ON public.audit_events USING ((org_id = public.app_current_org_id())) WITH CHECK ((org_id = public.app_current_org_id()));

--
-- Name: decisions; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.decisions ENABLE ROW LEVEL SECURITY;

--
-- Name: decisions decisions_tenant_isolation; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY decisions_tenant_isolation ON public.decisions USING ((org_id = public.app_current_org_id())) WITH CHECK ((org_id = public.app_current_org_id()));

--
-- Name: finding_feedback; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.finding_feedback ENABLE ROW LEVEL SECURITY;

--
-- Name: finding_feedback finding_feedback_tenant_isolation; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY finding_feedback_tenant_isolation ON public.finding_feedback USING ((org_id = public.app_current_org_id())) WITH CHECK ((org_id = public.app_current_org_id()));

--
-- Name: findings; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.findings ENABLE ROW LEVEL SECURITY;

--
-- Name: findings findings_tenant_isolation; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY findings_tenant_isolation ON public.findings USING ((org_id = public.app_current_org_id())) WITH CHECK ((org_id = public.app_current_org_id()));

--
-- Name: invites; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.invites ENABLE ROW LEVEL SECURITY;

--
-- Name: invites invites_tenant_isolation; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY invites_tenant_isolation ON public.invites USING ((org_id = public.app_current_org_id())) WITH CHECK ((org_id = public.app_current_org_id()));

--
-- Name: memberships; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.memberships ENABLE ROW LEVEL SECURITY;

--
-- Name: memberships memberships_tenant_isolation; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY memberships_tenant_isolation ON public.memberships USING ((org_id = public.app_current_org_id())) WITH CHECK ((org_id = public.app_current_org_id()));

--
-- Name: org_llm_keys; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.org_llm_keys ENABLE ROW LEVEL SECURITY;

--
-- Name: org_llm_keys org_llm_keys_tenant_isolation; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY org_llm_keys_tenant_isolation ON public.org_llm_keys USING ((org_id = public.app_current_org_id())) WITH CHECK ((org_id = public.app_current_org_id()));

--
-- Name: org_repo_defaults; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.org_repo_defaults ENABLE ROW LEVEL SECURITY;

--
-- Name: org_repo_defaults org_repo_defaults_tenant_isolation; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY org_repo_defaults_tenant_isolation ON public.org_repo_defaults USING ((org_id = public.app_current_org_id())) WITH CHECK ((org_id = public.app_current_org_id()));

--
-- Name: orgs; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.orgs ENABLE ROW LEVEL SECURITY;

--
-- Name: orgs orgs_tenant_isolation; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY orgs_tenant_isolation ON public.orgs USING ((id = public.app_current_org_id())) WITH CHECK ((id = public.app_current_org_id()));

--
-- Name: repo_index_state; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.repo_index_state ENABLE ROW LEVEL SECURITY;

--
-- Name: repo_index_state repo_index_state_tenant_isolation; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY repo_index_state_tenant_isolation ON public.repo_index_state USING ((org_id = public.app_current_org_id())) WITH CHECK ((org_id = public.app_current_org_id()));

--
-- Name: repos; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.repos ENABLE ROW LEVEL SECURITY;

--
-- Name: repos repos_tenant_isolation; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY repos_tenant_isolation ON public.repos USING ((org_id = public.app_current_org_id())) WITH CHECK ((org_id = public.app_current_org_id()));

--
-- Name: review_runs; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.review_runs ENABLE ROW LEVEL SECURITY;

--
-- Name: review_runs review_runs_tenant_isolation; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY review_runs_tenant_isolation ON public.review_runs USING ((org_id = public.app_current_org_id())) WITH CHECK ((org_id = public.app_current_org_id()));

--
-- Name: users; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;

--
-- Name: users users_tenant_isolation; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY users_tenant_isolation ON public.users USING ((org_id = public.app_current_org_id())) WITH CHECK ((org_id = public.app_current_org_id()));

--
-- Name: SCHEMA public; Type: ACL; Schema: -; Owner: -
--

GRANT USAGE ON SCHEMA public TO tently_app;

--
-- Name: FUNCTION halfvec_in(cstring, oid, integer); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.halfvec_in(cstring, oid, integer) TO tently_app;

--
-- Name: FUNCTION halfvec_out(public.halfvec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.halfvec_out(public.halfvec) TO tently_app;

--
-- Name: FUNCTION halfvec_recv(internal, oid, integer); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.halfvec_recv(internal, oid, integer) TO tently_app;

--
-- Name: FUNCTION halfvec_send(public.halfvec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.halfvec_send(public.halfvec) TO tently_app;

--
-- Name: FUNCTION halfvec_typmod_in(cstring[]); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.halfvec_typmod_in(cstring[]) TO tently_app;

--
-- Name: FUNCTION sparsevec_in(cstring, oid, integer); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.sparsevec_in(cstring, oid, integer) TO tently_app;

--
-- Name: FUNCTION sparsevec_out(public.sparsevec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.sparsevec_out(public.sparsevec) TO tently_app;

--
-- Name: FUNCTION sparsevec_recv(internal, oid, integer); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.sparsevec_recv(internal, oid, integer) TO tently_app;

--
-- Name: FUNCTION sparsevec_send(public.sparsevec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.sparsevec_send(public.sparsevec) TO tently_app;

--
-- Name: FUNCTION sparsevec_typmod_in(cstring[]); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.sparsevec_typmod_in(cstring[]) TO tently_app;

--
-- Name: FUNCTION vector_in(cstring, oid, integer); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.vector_in(cstring, oid, integer) TO tently_app;

--
-- Name: FUNCTION vector_out(public.vector); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.vector_out(public.vector) TO tently_app;

--
-- Name: FUNCTION vector_recv(internal, oid, integer); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.vector_recv(internal, oid, integer) TO tently_app;

--
-- Name: FUNCTION vector_send(public.vector); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.vector_send(public.vector) TO tently_app;

--
-- Name: FUNCTION vector_typmod_in(cstring[]); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.vector_typmod_in(cstring[]) TO tently_app;

--
-- Name: FUNCTION array_to_halfvec(real[], integer, boolean); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.array_to_halfvec(real[], integer, boolean) TO tently_app;

--
-- Name: FUNCTION array_to_sparsevec(real[], integer, boolean); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.array_to_sparsevec(real[], integer, boolean) TO tently_app;

--
-- Name: FUNCTION array_to_vector(real[], integer, boolean); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.array_to_vector(real[], integer, boolean) TO tently_app;

--
-- Name: FUNCTION array_to_halfvec(double precision[], integer, boolean); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.array_to_halfvec(double precision[], integer, boolean) TO tently_app;

--
-- Name: FUNCTION array_to_sparsevec(double precision[], integer, boolean); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.array_to_sparsevec(double precision[], integer, boolean) TO tently_app;

--
-- Name: FUNCTION array_to_vector(double precision[], integer, boolean); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.array_to_vector(double precision[], integer, boolean) TO tently_app;

--
-- Name: FUNCTION array_to_halfvec(integer[], integer, boolean); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.array_to_halfvec(integer[], integer, boolean) TO tently_app;

--
-- Name: FUNCTION array_to_sparsevec(integer[], integer, boolean); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.array_to_sparsevec(integer[], integer, boolean) TO tently_app;

--
-- Name: FUNCTION array_to_vector(integer[], integer, boolean); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.array_to_vector(integer[], integer, boolean) TO tently_app;

--
-- Name: FUNCTION array_to_halfvec(numeric[], integer, boolean); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.array_to_halfvec(numeric[], integer, boolean) TO tently_app;

--
-- Name: FUNCTION array_to_sparsevec(numeric[], integer, boolean); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.array_to_sparsevec(numeric[], integer, boolean) TO tently_app;

--
-- Name: FUNCTION array_to_vector(numeric[], integer, boolean); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.array_to_vector(numeric[], integer, boolean) TO tently_app;

--
-- Name: FUNCTION halfvec_to_float4(public.halfvec, integer, boolean); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.halfvec_to_float4(public.halfvec, integer, boolean) TO tently_app;

--
-- Name: FUNCTION halfvec(public.halfvec, integer, boolean); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.halfvec(public.halfvec, integer, boolean) TO tently_app;

--
-- Name: FUNCTION halfvec_to_sparsevec(public.halfvec, integer, boolean); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.halfvec_to_sparsevec(public.halfvec, integer, boolean) TO tently_app;

--
-- Name: FUNCTION halfvec_to_vector(public.halfvec, integer, boolean); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.halfvec_to_vector(public.halfvec, integer, boolean) TO tently_app;

--
-- Name: FUNCTION sparsevec_to_halfvec(public.sparsevec, integer, boolean); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.sparsevec_to_halfvec(public.sparsevec, integer, boolean) TO tently_app;

--
-- Name: FUNCTION sparsevec(public.sparsevec, integer, boolean); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.sparsevec(public.sparsevec, integer, boolean) TO tently_app;

--
-- Name: FUNCTION sparsevec_to_vector(public.sparsevec, integer, boolean); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.sparsevec_to_vector(public.sparsevec, integer, boolean) TO tently_app;

--
-- Name: FUNCTION vector_to_float4(public.vector, integer, boolean); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.vector_to_float4(public.vector, integer, boolean) TO tently_app;

--
-- Name: FUNCTION vector_to_halfvec(public.vector, integer, boolean); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.vector_to_halfvec(public.vector, integer, boolean) TO tently_app;

--
-- Name: FUNCTION vector_to_sparsevec(public.vector, integer, boolean); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.vector_to_sparsevec(public.vector, integer, boolean) TO tently_app;

--
-- Name: FUNCTION vector(public.vector, integer, boolean); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.vector(public.vector, integer, boolean) TO tently_app;

--
-- Name: TABLE memberships; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.memberships TO tently_app;

--
-- Name: FUNCTION accept_invite(p_token text, p_github_user_id bigint, p_github_login text, p_accepter_email text); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.accept_invite(p_token text, p_github_user_id bigint, p_github_login text, p_accepter_email text) TO tently_app;

--
-- Name: TABLE api_keys; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.api_keys TO tently_app;

--
-- Name: FUNCTION api_key_by_hash(p_hashed_key text); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.api_key_by_hash(p_hashed_key text) TO tently_app;

--
-- Name: FUNCTION app_current_org_id(); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.app_current_org_id() TO tently_app;

--
-- Name: FUNCTION binary_quantize(public.halfvec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.binary_quantize(public.halfvec) TO tently_app;

--
-- Name: FUNCTION binary_quantize(public.vector); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.binary_quantize(public.vector) TO tently_app;

--
-- Name: FUNCTION cosine_distance(public.halfvec, public.halfvec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.cosine_distance(public.halfvec, public.halfvec) TO tently_app;

--
-- Name: FUNCTION cosine_distance(public.sparsevec, public.sparsevec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.cosine_distance(public.sparsevec, public.sparsevec) TO tently_app;

--
-- Name: FUNCTION cosine_distance(public.vector, public.vector); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.cosine_distance(public.vector, public.vector) TO tently_app;

--
-- Name: TABLE orgs; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.orgs TO tently_app;

--
-- Name: FUNCTION create_org(p_name text, p_github_login text, p_created_by bigint); Type: ACL; Schema: public; Owner: -
--

REVOKE ALL ON FUNCTION public.create_org(p_name text, p_github_login text, p_created_by bigint) FROM PUBLIC;
GRANT ALL ON FUNCTION public.create_org(p_name text, p_github_login text, p_created_by bigint) TO tently_app;

--
-- Name: FUNCTION decline_invite(p_token text, p_email text); Type: ACL; Schema: public; Owner: -
--

REVOKE ALL ON FUNCTION public.decline_invite(p_token text, p_email text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.decline_invite(p_token text, p_email text) TO tently_app;

--
-- Name: FUNCTION halfvec_accum(double precision[], public.halfvec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.halfvec_accum(double precision[], public.halfvec) TO tently_app;

--
-- Name: FUNCTION halfvec_add(public.halfvec, public.halfvec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.halfvec_add(public.halfvec, public.halfvec) TO tently_app;

--
-- Name: FUNCTION halfvec_avg(double precision[]); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.halfvec_avg(double precision[]) TO tently_app;

--
-- Name: FUNCTION halfvec_cmp(public.halfvec, public.halfvec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.halfvec_cmp(public.halfvec, public.halfvec) TO tently_app;

--
-- Name: FUNCTION halfvec_combine(double precision[], double precision[]); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.halfvec_combine(double precision[], double precision[]) TO tently_app;

--
-- Name: FUNCTION halfvec_concat(public.halfvec, public.halfvec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.halfvec_concat(public.halfvec, public.halfvec) TO tently_app;

--
-- Name: FUNCTION halfvec_eq(public.halfvec, public.halfvec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.halfvec_eq(public.halfvec, public.halfvec) TO tently_app;

--
-- Name: FUNCTION halfvec_ge(public.halfvec, public.halfvec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.halfvec_ge(public.halfvec, public.halfvec) TO tently_app;

--
-- Name: FUNCTION halfvec_gt(public.halfvec, public.halfvec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.halfvec_gt(public.halfvec, public.halfvec) TO tently_app;

--
-- Name: FUNCTION halfvec_l2_squared_distance(public.halfvec, public.halfvec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.halfvec_l2_squared_distance(public.halfvec, public.halfvec) TO tently_app;

--
-- Name: FUNCTION halfvec_le(public.halfvec, public.halfvec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.halfvec_le(public.halfvec, public.halfvec) TO tently_app;

--
-- Name: FUNCTION halfvec_lt(public.halfvec, public.halfvec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.halfvec_lt(public.halfvec, public.halfvec) TO tently_app;

--
-- Name: FUNCTION halfvec_mul(public.halfvec, public.halfvec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.halfvec_mul(public.halfvec, public.halfvec) TO tently_app;

--
-- Name: FUNCTION halfvec_ne(public.halfvec, public.halfvec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.halfvec_ne(public.halfvec, public.halfvec) TO tently_app;

--
-- Name: FUNCTION halfvec_negative_inner_product(public.halfvec, public.halfvec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.halfvec_negative_inner_product(public.halfvec, public.halfvec) TO tently_app;

--
-- Name: FUNCTION halfvec_spherical_distance(public.halfvec, public.halfvec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.halfvec_spherical_distance(public.halfvec, public.halfvec) TO tently_app;

--
-- Name: FUNCTION halfvec_sub(public.halfvec, public.halfvec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.halfvec_sub(public.halfvec, public.halfvec) TO tently_app;

--
-- Name: FUNCTION hamming_distance(bit, bit); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.hamming_distance(bit, bit) TO tently_app;

--
-- Name: FUNCTION hnsw_bit_support(internal); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.hnsw_bit_support(internal) TO tently_app;

--
-- Name: FUNCTION hnsw_halfvec_support(internal); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.hnsw_halfvec_support(internal) TO tently_app;

--
-- Name: FUNCTION hnsw_sparsevec_support(internal); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.hnsw_sparsevec_support(internal) TO tently_app;

--
-- Name: FUNCTION hnswhandler(internal); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.hnswhandler(internal) TO tently_app;

--
-- Name: FUNCTION inner_product(public.halfvec, public.halfvec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.inner_product(public.halfvec, public.halfvec) TO tently_app;

--
-- Name: FUNCTION inner_product(public.sparsevec, public.sparsevec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.inner_product(public.sparsevec, public.sparsevec) TO tently_app;

--
-- Name: FUNCTION inner_product(public.vector, public.vector); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.inner_product(public.vector, public.vector) TO tently_app;

--
-- Name: TABLE invites; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.invites TO tently_app;

--
-- Name: FUNCTION invite_by_token(p_token text); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.invite_by_token(p_token text) TO tently_app;

--
-- Name: FUNCTION invites_for_email(p_email text); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.invites_for_email(p_email text) TO tently_app;

--
-- Name: FUNCTION ivfflat_bit_support(internal); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.ivfflat_bit_support(internal) TO tently_app;

--
-- Name: FUNCTION ivfflat_halfvec_support(internal); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.ivfflat_halfvec_support(internal) TO tently_app;

--
-- Name: FUNCTION ivfflathandler(internal); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.ivfflathandler(internal) TO tently_app;

--
-- Name: FUNCTION jaccard_distance(bit, bit); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.jaccard_distance(bit, bit) TO tently_app;

--
-- Name: FUNCTION l1_distance(public.halfvec, public.halfvec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.l1_distance(public.halfvec, public.halfvec) TO tently_app;

--
-- Name: FUNCTION l1_distance(public.sparsevec, public.sparsevec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.l1_distance(public.sparsevec, public.sparsevec) TO tently_app;

--
-- Name: FUNCTION l1_distance(public.vector, public.vector); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.l1_distance(public.vector, public.vector) TO tently_app;

--
-- Name: FUNCTION l2_distance(public.halfvec, public.halfvec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.l2_distance(public.halfvec, public.halfvec) TO tently_app;

--
-- Name: FUNCTION l2_distance(public.sparsevec, public.sparsevec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.l2_distance(public.sparsevec, public.sparsevec) TO tently_app;

--
-- Name: FUNCTION l2_distance(public.vector, public.vector); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.l2_distance(public.vector, public.vector) TO tently_app;

--
-- Name: FUNCTION l2_norm(public.halfvec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.l2_norm(public.halfvec) TO tently_app;

--
-- Name: FUNCTION l2_norm(public.sparsevec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.l2_norm(public.sparsevec) TO tently_app;

--
-- Name: FUNCTION l2_normalize(public.halfvec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.l2_normalize(public.halfvec) TO tently_app;

--
-- Name: FUNCTION l2_normalize(public.sparsevec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.l2_normalize(public.sparsevec) TO tently_app;

--
-- Name: FUNCTION l2_normalize(public.vector); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.l2_normalize(public.vector) TO tently_app;

--
-- Name: FUNCTION membership_for_user(p_org_id uuid, p_github_user_id bigint); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.membership_for_user(p_org_id uuid, p_github_user_id bigint) TO tently_app;

--
-- Name: FUNCTION org_by_github_login(p_login text); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.org_by_github_login(p_login text) TO tently_app;

--
-- Name: FUNCTION org_by_id(p_id uuid); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.org_by_id(p_id uuid) TO tently_app;

--
-- Name: FUNCTION org_for_installation(p_installation_id bigint); Type: ACL; Schema: public; Owner: -
--

REVOKE ALL ON FUNCTION public.org_for_installation(p_installation_id bigint) FROM PUBLIC;
GRANT ALL ON FUNCTION public.org_for_installation(p_installation_id bigint) TO tently_app;

--
-- Name: TABLE repos; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.repos TO tently_app;

--
-- Name: FUNCTION repo_by_github_id(p_github_repo_id bigint); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.repo_by_github_id(p_github_repo_id bigint) TO tently_app;

--
-- Name: FUNCTION repo_by_installation(p_installation_id bigint, p_full_name text); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.repo_by_installation(p_installation_id bigint, p_full_name text) TO tently_app;

--
-- Name: FUNCTION sparsevec_cmp(public.sparsevec, public.sparsevec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.sparsevec_cmp(public.sparsevec, public.sparsevec) TO tently_app;

--
-- Name: FUNCTION sparsevec_eq(public.sparsevec, public.sparsevec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.sparsevec_eq(public.sparsevec, public.sparsevec) TO tently_app;

--
-- Name: FUNCTION sparsevec_ge(public.sparsevec, public.sparsevec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.sparsevec_ge(public.sparsevec, public.sparsevec) TO tently_app;

--
-- Name: FUNCTION sparsevec_gt(public.sparsevec, public.sparsevec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.sparsevec_gt(public.sparsevec, public.sparsevec) TO tently_app;

--
-- Name: FUNCTION sparsevec_l2_squared_distance(public.sparsevec, public.sparsevec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.sparsevec_l2_squared_distance(public.sparsevec, public.sparsevec) TO tently_app;

--
-- Name: FUNCTION sparsevec_le(public.sparsevec, public.sparsevec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.sparsevec_le(public.sparsevec, public.sparsevec) TO tently_app;

--
-- Name: FUNCTION sparsevec_lt(public.sparsevec, public.sparsevec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.sparsevec_lt(public.sparsevec, public.sparsevec) TO tently_app;

--
-- Name: FUNCTION sparsevec_ne(public.sparsevec, public.sparsevec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.sparsevec_ne(public.sparsevec, public.sparsevec) TO tently_app;

--
-- Name: FUNCTION sparsevec_negative_inner_product(public.sparsevec, public.sparsevec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.sparsevec_negative_inner_product(public.sparsevec, public.sparsevec) TO tently_app;

--
-- Name: FUNCTION subvector(public.halfvec, integer, integer); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.subvector(public.halfvec, integer, integer) TO tently_app;

--
-- Name: FUNCTION subvector(public.vector, integer, integer); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.subvector(public.vector, integer, integer) TO tently_app;

--
-- Name: FUNCTION vector_accum(double precision[], public.vector); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.vector_accum(double precision[], public.vector) TO tently_app;

--
-- Name: FUNCTION vector_add(public.vector, public.vector); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.vector_add(public.vector, public.vector) TO tently_app;

--
-- Name: FUNCTION vector_avg(double precision[]); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.vector_avg(double precision[]) TO tently_app;

--
-- Name: FUNCTION vector_cmp(public.vector, public.vector); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.vector_cmp(public.vector, public.vector) TO tently_app;

--
-- Name: FUNCTION vector_combine(double precision[], double precision[]); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.vector_combine(double precision[], double precision[]) TO tently_app;

--
-- Name: FUNCTION vector_concat(public.vector, public.vector); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.vector_concat(public.vector, public.vector) TO tently_app;

--
-- Name: FUNCTION vector_dims(public.halfvec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.vector_dims(public.halfvec) TO tently_app;

--
-- Name: FUNCTION vector_dims(public.vector); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.vector_dims(public.vector) TO tently_app;

--
-- Name: FUNCTION vector_eq(public.vector, public.vector); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.vector_eq(public.vector, public.vector) TO tently_app;

--
-- Name: FUNCTION vector_ge(public.vector, public.vector); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.vector_ge(public.vector, public.vector) TO tently_app;

--
-- Name: FUNCTION vector_gt(public.vector, public.vector); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.vector_gt(public.vector, public.vector) TO tently_app;

--
-- Name: FUNCTION vector_l2_squared_distance(public.vector, public.vector); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.vector_l2_squared_distance(public.vector, public.vector) TO tently_app;

--
-- Name: FUNCTION vector_le(public.vector, public.vector); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.vector_le(public.vector, public.vector) TO tently_app;

--
-- Name: FUNCTION vector_lt(public.vector, public.vector); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.vector_lt(public.vector, public.vector) TO tently_app;

--
-- Name: FUNCTION vector_mul(public.vector, public.vector); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.vector_mul(public.vector, public.vector) TO tently_app;

--
-- Name: FUNCTION vector_ne(public.vector, public.vector); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.vector_ne(public.vector, public.vector) TO tently_app;

--
-- Name: FUNCTION vector_negative_inner_product(public.vector, public.vector); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.vector_negative_inner_product(public.vector, public.vector) TO tently_app;

--
-- Name: FUNCTION vector_norm(public.vector); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.vector_norm(public.vector) TO tently_app;

--
-- Name: FUNCTION vector_spherical_distance(public.vector, public.vector); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.vector_spherical_distance(public.vector, public.vector) TO tently_app;

--
-- Name: FUNCTION vector_sub(public.vector, public.vector); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.vector_sub(public.vector, public.vector) TO tently_app;

--
-- Name: FUNCTION workspaces_for_user(p_github_user_id bigint); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.workspaces_for_user(p_github_user_id bigint) TO tently_app;

--
-- Name: FUNCTION avg(public.halfvec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.avg(public.halfvec) TO tently_app;

--
-- Name: FUNCTION avg(public.vector); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.avg(public.vector) TO tently_app;

--
-- Name: FUNCTION sum(public.halfvec); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.sum(public.halfvec) TO tently_app;

--
-- Name: FUNCTION sum(public.vector); Type: ACL; Schema: public; Owner: -
--

GRANT ALL ON FUNCTION public.sum(public.vector) TO tently_app;

--
-- Name: TABLE audit_events; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,INSERT ON TABLE public.audit_events TO tently_app;

--
-- Name: TABLE decisions; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.decisions TO tently_app;

--
-- Name: TABLE finding_feedback; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.finding_feedback TO tently_app;

--
-- Name: TABLE findings; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.findings TO tently_app;

--
-- Name: TABLE org_llm_keys; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.org_llm_keys TO tently_app;

--
-- Name: TABLE org_repo_defaults; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.org_repo_defaults TO tently_app;

--
-- Name: TABLE repo_index_state; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.repo_index_state TO tently_app;

--
-- Name: TABLE review_runs; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,INSERT ON TABLE public.review_runs TO tently_app;

--
-- Name: TABLE session; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.session TO tently_app;

--
-- Name: TABLE users; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.users TO tently_app;

--
-- Name: TABLE webhook_deliveries; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.webhook_deliveries TO tently_app;

--
-- Name: DEFAULT PRIVILEGES FOR FUNCTIONS; Type: DEFAULT ACL; Schema: public; Owner: -
--

ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON FUNCTIONS TO tently_app;

--
-- Name: DEFAULT PRIVILEGES FOR TABLES; Type: DEFAULT ACL; Schema: public; Owner: -
--

ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT,INSERT,DELETE,UPDATE ON TABLES TO tently_app;

--
-- PostgreSQL database dump complete
--
