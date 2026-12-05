BEGIN;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
    public.audit_events, public.dataset_build_jobs, public.dataset_build_lineage,
    public.dataset_versions, public.deployments, public.endpoint_routes, public.evaluation_results,
    public.idempotency_keys, public.ingestion_attempts, public.ingestion_idempotency_keys,
    public.ingestion_jobs, public.ingestion_source_definitions, public.ml_tenants,
    public.mlflow_tracking_operations, public.model_public_contracts, public.model_usage_reviews,
    public.model_version_bindings, public.outbox_events, public.promotion_approvals,
    public.raw_snapshots, public.training_attempts, public.training_jobs
TO ml_db_runtime;
DO $$
BEGIN
    IF has_schema_privilege('ml_db_runtime', 'public', 'CREATE')
        OR has_database_privilege('ml_db_runtime', 'ml', 'CREATE')
        OR has_schema_privilege('ml_db_runtime', 'identity', 'USAGE')
    THEN
        RAISE EXCEPTION 'Unexpected effective privilege for the local ML runtime login';
    END IF;
END
$$;
COMMIT;
