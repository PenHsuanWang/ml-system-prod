FROM python:3.12-slim AS api
WORKDIR /app
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
COPY pyproject.toml README.md alembic.ini server.py worker.py manage.py ./
COPY src ./src
COPY bootstrap ./bootstrap
COPY migrations ./migrations
RUN install -d -m 0755 /app/deploy
COPY --chmod=0644 deploy/identity-grants.sql deploy/ml-compose-migrate.sh deploy/ml-compose-runtime-grants.sql deploy/ml-compose-postgres.sh deploy/ml-compose-postgres.sql ./deploy/
RUN apt-get update && apt-get install -y --no-install-recommends postgresql-client && rm -rf /var/lib/apt/lists/*
# COPY preserves host modes. Package source must be readable by the non-root runtime.
RUN chmod -R a+rX src bootstrap migrations && chmod a+r pyproject.toml README.md alembic.ini server.py worker.py manage.py \
    && pip install --no-cache-dir '.[observability]' && useradd --uid 10001 --create-home mlapp && mkdir -p var && chown mlapp:mlapp var
USER mlapp
CMD ["uvicorn", "bootstrap.ml_api:create_app", "--factory", "--host", "0.0.0.0", "--port", "8000", "--limit-concurrency", "64"]

FROM api AS contract-export
USER root
RUN install -d -m 0755 /app/scripts
COPY --chmod=0644 scripts/export_openapi.py scripts/export_prefixed_compose_contracts.py ./scripts/
USER mlapp
CMD ["python", "-m", "scripts.export_prefixed_compose_contracts"]

FROM api AS ingestion
USER root
RUN pip install --no-cache-dir '.[databricks]'
USER mlapp
CMD ["python", "-m", "bootstrap.ingestion_cli", "work"]

FROM ingestion AS ingestion-test
USER root
COPY tests ./tests
COPY scripts ./scripts
RUN pip install --no-cache-dir '.[dev]'
ENV RUFF_CACHE_DIR=/home/mlapp/.cache/ruff MYPY_CACHE_DIR=/home/mlapp/.cache/mypy
USER mlapp
CMD ["python", "-m", "pytest", "tests/ml/ingestion/test_http_e2e.py", "tests/ml/ingestion/test_production_bootstrap.py", "-q"]

FROM api AS training
USER root
RUN pip install --no-cache-dir torch==2.6.0 --index-url https://download.pytorch.org/whl/cpu && pip install --no-cache-dir 'mlflow-skinny==3.6.0' 'numpy>=1.26,<3'
ENV OMP_NUM_THREADS=1 MKL_NUM_THREADS=1 OPENBLAS_NUM_THREADS=1 MLFLOW_HTTP_REQUEST_TIMEOUT=5 MLFLOW_HTTP_REQUEST_MAX_RETRIES=1
USER mlapp
CMD ["taskiq", "worker", "bootstrap.ml_worker:broker", "--workers", "1", "--max-async-tasks", "1", "--ack-type", "manual"]

FROM training AS acceptance
USER root
RUN apt-get update && apt-get install -y --no-install-recommends git && rm -rf /var/lib/apt/lists/*
COPY tests ./tests
COPY scripts ./scripts
COPY deploy/k8s ./deploy/k8s
COPY --chmod=0644 .github/workflows/k8s-acceptance.yml ./.github/workflows/k8s-acceptance.yml
COPY .gitignore .env.ml.production.example compose.ml*.yaml ./
# COPY --chmod can also set the mode on newly created parent directories.
RUN chmod 0755 .github .github/workflows \
    && pip install --no-cache-dir '.[dev,mongo,training,ebm,observability]'
USER mlapp
CMD ["python", "scripts/verify_ml_acceptance.py", "--require-stack", "--output-dir", "/app/var/acceptance"]

FROM training AS ebm
USER root
RUN pip install --no-cache-dir 'scipy>=1.13,<2'
USER mlapp
CMD ["python", "-m", "bootstrap.ebm_cli", "smoke", "--output", "/app/var/ebm-smoke"]

FROM ebm AS production
USER root
RUN pip install --no-cache-dir '.[databricks]'
ARG ML_RELEASE_CODE_REVISION
RUN python -c 'import re,sys; from pathlib import Path; assert re.fullmatch(r"[a-f0-9]{40}", sys.argv[1]), "A complete release Git revision is required"; record = Path("/etc/ml-system-source-revision"); record.write_text(sys.argv[1] + "\n"); record.chmod(0o444)' "$ML_RELEASE_CODE_REVISION"
LABEL org.opencontainers.image.revision="${ML_RELEASE_CODE_REVISION}" \
      org.opencontainers.image.source="https://github.com/PenHsuanWang/ml-system-prod"
USER mlapp
ENTRYPOINT ["python", "-m", "bootstrap.deployment_entrypoint"]
CMD ["uvicorn", "bootstrap.ml_api:create_app", "--factory", "--host", "0.0.0.0", "--port", "8000", "--limit-concurrency", "64"]

FROM production AS k8s-acceptance
USER root
RUN apt-get update && apt-get install -y --no-install-recommends git && rm -rf /var/lib/apt/lists/*
COPY tests ./tests
COPY scripts ./scripts
COPY deploy/k8s ./deploy/k8s
COPY .gitignore .env.ml.production.example compose.ml*.yaml ./
RUN pip install --no-cache-dir '.[dev]' 'PyYAML>=6,<7'
USER mlapp

FROM python:3.12-slim AS serving
WORKDIR /app
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 OMP_NUM_THREADS=1 MKL_NUM_THREADS=1
RUN pip install --no-cache-dir torch==2.6.0 --index-url https://download.pytorch.org/whl/cpu && pip install --no-cache-dir 'numpy>=1.26,<3' 'fastapi>=0.115,<1' 'uvicorn>=0.30,<1' 'pydantic>=2.8,<3' 'httpx>=0.27,<1' 'PyJWT[crypto]>=2.10,<3' 'SQLAlchemy>=2.0.44,<2.1' 'psycopg[binary]>=3.2,<4' 'mlflow-skinny==3.6.0' 'opentelemetry-sdk>=1.28,<2' 'opentelemetry-exporter-otlp-proto-http>=1.28,<2'
COPY src ./src
COPY bootstrap ./bootstrap
RUN chmod -R a+rX src bootstrap && useradd --uid 10001 --create-home mlapp
USER mlapp
CMD ["python", "-m", "bootstrap.ml_serving", "--host", "0.0.0.0", "--port", "8001"]
