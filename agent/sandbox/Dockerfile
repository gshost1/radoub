# Toolchains for rerunning Linux CI jobs. Versions pinned; bump deliberately.
FROM node:24.21.0-bookworm

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      python3 python3-pip python3-venv python-is-python3 build-essential pkg-config libssl-dev git jq ripgrep ca-certificates curl unzip \
 && rm -rf /var/lib/apt/lists/* \
 && npm install -g bun@1.4.3 \
 && npm cache clean --force

ENV PIP_BREAK_SYSTEM_PACKAGES=1 CI=true
