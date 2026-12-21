FROM node:22-bookworm-slim

ARG PI_PACKAGE=@earendil-works/pi-coding-agent

RUN apt-get update && apt-get install -y --no-install-recommends \
      git \
      ripgrep \
      jq \
      ca-certificates \
      curl \
    && rm -rf /var/lib/apt/lists/*

# Install Pi coding agent (configurable via --build-arg PI_PACKAGE=...)
RUN npm install -g "${PI_PACKAGE}" && node -v && npm cache clean --force

# Install packed @clype/ae tarball (built without eval/ or repo root)
COPY clype-ae.tgz /tmp/clype-ae.tgz
RUN npm install -g /tmp/clype-ae.tgz && rm -f /tmp/clype-ae.tgz && ae --version

# Create isolated non-root user
RUN useradd -m -s /bin/bash agent \
    && mkdir -p /workspace /ae-state /eval-out /home/agent/.pi/agent \
    && chown -R agent:agent /workspace /ae-state /eval-out /home/agent

ENV AE_HOME=/ae-state \
    HARNESS_HOME=/ae-state \
    HOME=/home/agent \
    TMPDIR=/tmp \
    NO_COLOR=1

USER agent
WORKDIR /workspace
