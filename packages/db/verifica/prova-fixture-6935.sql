-- Solo per un PostgreSQL vuoto e isolato in ambiente di prova; mai in produzione.
CREATE ROLE paperclip_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
-- La 0418 crea lo schema verifica come app: il fixture deve consentirlo sul DB isolato.
SELECT format('GRANT CREATE ON DATABASE %I TO paperclip_app', current_database()) \gexec
GRANT CREATE ON SCHEMA public TO paperclip_app;
SET ROLE paperclip_app;
CREATE TABLE public.issues (
  id uuid PRIMARY KEY,
  company_id uuid NOT NULL,
  title text NOT NULL,
  description text,
  status text NOT NULL,
  created_by_agent_id uuid,
  created_by_user_id text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.activity_log (
  id uuid PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now(),
  actor_type text,
  actor_id text,
  agent_id uuid,
  entity_type text,
  entity_id text,
  action text,
  details jsonb NOT NULL DEFAULT '{}'
);
CREATE TABLE public.agents (id uuid PRIMARY KEY);
CREATE TABLE public.approvals (id uuid PRIMARY KEY);
CREATE TABLE public.issue_approvals (id uuid PRIMARY KEY);
INSERT INTO public.issues (id, company_id, title, description, status) VALUES
  ('00000000-0000-4000-8000-000000006935', '00000000-0000-4000-8000-000000000001',
   'Verifica esistente', E'Testo\n\n## Verifica\n- condizione iniziale', 'todo'),
  ('00000000-0000-4000-8000-000000006936', '00000000-0000-4000-8000-000000000001',
   'Nuova verifica', 'Testo senza verifica', 'todo');
RESET ROLE;
