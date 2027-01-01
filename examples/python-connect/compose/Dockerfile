# One image for both containers: the wheel carries the service and the Python client. No Rust here.
FROM python:3.11-slim
COPY dist/*.whl /tmp/wheels/
# By name, so that pip takes the wheel of this image's architecture when dist/ holds both.
RUN pip install --no-cache-dir --no-index --find-links /tmp/wheels vta-kit-connect && rm -rf /tmp/wheels \
    && useradd --system --uid 10001 app \
    && install -d -o 10001 -m 700 /var/lib/connect /var/lib/app
COPY example.py /app/
WORKDIR /var/lib/app
USER app
