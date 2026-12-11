ARG PYTHON_BASE
FROM ${PYTHON_BASE}
COPY execute.py /opt/d4t4gent/execute.py
USER 65532:65532
WORKDIR /tmp
ENTRYPOINT ["/usr/local/bin/python", "-I", "-B", "/opt/d4t4gent/execute.py"]
