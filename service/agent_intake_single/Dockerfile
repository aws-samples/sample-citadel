# Official Python base image: ghcr.io/astral-sh/uv has no python3.15 tag yet
# (confirmed via `docker manifest inspect ghcr.io/astral-sh/uv:latest` —
# the image only ships python3.9 through python3.13 variants), so this
# Dockerfile uses the official `python:3.15-slim-bookworm` base and copies
# the `uv`/`uvx` binaries in from astral-sh's dedicated uv-only image
# instead. uv version resolved from `curl -s
# https://api.github.com/repos/astral-sh/uv/releases/latest` (tag_name
# "0.13.9") on 2026-11-22. The uv stage is pinned to the multi-platform
# image INDEX digest (Docker-Content-Digest of the 0.13.9 manifest on ghcr.io),
# not a single-platform child manifest, so the build resolves the uv binary
# that matches the build platform (linux/arm64 in production and CI).
FROM python:3.15-slim-bookworm@sha256:498829c717b1e59fc42f0e7865eafe4e04ca0f70a3769d4ae70ba218df54507c
COPY --from=ghcr.io/astral-sh/uv:0.13.9@sha256:d3b601f0c7b118bc1753febf7c41cc80981df678445e0254284eecf84db79a7d /uv /uvx /bin/

WORKDIR /app

# All environment variables in one layer
ENV UV_SYSTEM_PYTHON=1 \
    UV_COMPILE_BYTECODE=0 \
    UV_NO_PROGRESS=1 \
    PYTHONUNBUFFERED=1 \
    DOCKER_CONTAINER=1 



COPY requirements.txt requirements.txt
# Install all dependencies in a single layer to avoid QEMU emulation hangs
RUN uv pip install -r requirements.txt "aws-opentelemetry-distro>=0.19.0"


# Signal that this is running in Docker for host binding logic
ENV DOCKER_CONTAINER=1

# Create non-root user
RUN useradd -m -u 1000 bedrock_agentcore


USER bedrock_agentcore

EXPOSE 9000
EXPOSE 8000
EXPOSE 8080

# Copy entire project (respecting .dockerignore), owned by the non-root user
COPY --chown=bedrock_agentcore:bedrock_agentcore . .

# AgentCore Runtime serves GET /ping on port 8080 (bedrock_agentcore SDK default;
# binds 0.0.0.0 because DOCKER_CONTAINER is set). urlopen raises on non-2xx or refused connections.
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
    CMD ["python", "-c", "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8080/ping', timeout=3)"]

# Run the agent entrypoint directly
CMD ["opentelemetry-instrument", "python", "agent.py"]
