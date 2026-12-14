ARG PYTHON_BASE
FROM ${PYTHON_BASE} AS base
COPY execute.py /opt/d4t4gent/execute.py
ENV TZ=UTC OPENBLAS_NUM_THREADS=1 OMP_NUM_THREADS=1 MKL_NUM_THREADS=1 NUMEXPR_NUM_THREADS=1 POLARS_MAX_THREADS=1

# Fetch only hashed wheels in a disposable build stage, never inside an execution unit.
FROM base AS wheels
COPY requirements.lock /opt/d4t4gent/requirements.lock
RUN python -m pip download --no-cache-dir --only-binary=:all: --require-hashes -r /opt/d4t4gent/requirements.lock -d /wheels

FROM base AS science
COPY requirements.lock /opt/d4t4gent/requirements.lock
RUN --network=none --mount=type=bind,from=wheels,source=/wheels,target=/wheels \
    python -m pip install --no-cache-dir --no-index --find-links=/wheels --only-binary=:all: --require-hashes -r /opt/d4t4gent/requirements.lock && python -m pip check
USER 65532:65532
WORKDIR /tmp
ENTRYPOINT ["/usr/local/bin/python", "-I", "-B", "/opt/d4t4gent/execute.py"]

# Compatibility target remains the default and needs no network with BuildKit.
FROM base AS minimal
USER 65532:65532
WORKDIR /tmp
ENTRYPOINT ["/usr/local/bin/python", "-I", "-B", "/opt/d4t4gent/execute.py"]
