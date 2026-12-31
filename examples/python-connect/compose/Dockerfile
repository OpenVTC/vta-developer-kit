# One image for both containers: the wheel carries the service and the Python client. No Rust here.
FROM python:3.11-slim
COPY dist/*.whl /tmp/wheels/
RUN pip install --no-cache-dir /tmp/wheels/*.whl && rm -rf /tmp/wheels \
    && useradd --system --uid 10001 app \
    && install -d -o 10001 -m 700 /var/lib/connect /var/lib/app
COPY example.py /app/
WORKDIR /var/lib/app
USER app
