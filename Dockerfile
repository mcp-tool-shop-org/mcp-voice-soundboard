FROM ghcr.io/astral-sh/uv:0.13.7@sha256:96f40d3904aad8d0bd010539001d36c8e2188b981e1334471a90c4a1d93bb490 AS uv

FROM python:3.11-slim@sha256:7032841967d07aa3353905945dc186901c89b6b319c61425f4439f677a4a8a34 AS builder
COPY --from=uv /uv /bin/uv
WORKDIR /build
RUN apt-get update && apt-get install -y --no-install-recommends build-essential libsndfile1-dev && rm -rf /var/lib/apt/lists/*
COPY pyproject.toml uv.lock README.md LICENSE ./
COPY voice_soundboard/ voice_soundboard/
ENV UV_PROJECT_ENVIRONMENT=/opt/venv
RUN uv sync --locked --no-dev --extra kokoro --no-editable
ENV PATH="/opt/venv/bin:$PATH"

FROM python:3.11-slim@sha256:7032841967d07aa3353905945dc186901c89b6b319c61425f4439f677a4a8a34
RUN apt-get update && apt-get install -y --no-install-recommends libsndfile1 && rm -rf /var/lib/apt/lists/*
RUN groupadd -r vsb && useradd -r -g vsb vsb
WORKDIR /app
COPY --from=builder /opt/venv /opt/venv
ENV PATH="/opt/venv/bin:$PATH"
COPY --chown=vsb:vsb voice_soundboard/ voice_soundboard/
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1
USER vsb
ENTRYPOINT ["voice-soundboard"]
CMD ["--help"]
