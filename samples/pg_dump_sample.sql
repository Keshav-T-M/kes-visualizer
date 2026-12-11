-- PostgreSQL database dump (real-world pg_dump artifacts)
SET statement_timeout = 0;
SET lock_timeout = 0;
SELECT pg_catalog.set_config('search_path', '', false);

CREATE EXTENSION IF NOT EXISTS "uuid-ossp" WITH SCHEMA public;

CREATE TABLE public.accounts (
    id uuid NOT NULL,
    email character varying(255) NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE public.accounts OWNER TO postgres;

CREATE TABLE public.invoices (
    id integer NOT NULL,
    account_id uuid NOT NULL,
    amount numeric(10,2) NOT NULL
);

ALTER TABLE public.invoices OWNER TO postgres;

ALTER TABLE ONLY public.accounts
    ADD CONSTRAINT accounts_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.accounts
    ADD CONSTRAINT accounts_email_key UNIQUE (email);

ALTER TABLE ONLY public.invoices
    ADD CONSTRAINT invoices_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.invoices
    ADD CONSTRAINT invoices_account_fk FOREIGN KEY (account_id) REFERENCES public.accounts(id) ON DELETE CASCADE;

CREATE INDEX idx_invoices_account_id ON public.invoices USING btree (account_id);

ALTER TABLE public.invoices ENABLE ROW LEVEL SECURITY;

COPY public.accounts (id, email, created_at) FROM stdin;
00000000-0000-4000-8000-000000000001	demo@example.com	2026-12-01 00:00:00+00
\.