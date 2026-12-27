FROM node:24-bookworm AS node
FROM rust:1.95.0-bookworm
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
 && npm install --global pnpm@10.15.1 \
 && apt-get update && apt-get install -y --no-install-recommends \
 postgresql postgresql-client imagemagick python3 python3-venv xvfb xauth xdotool \
 libegl1-mesa-dev libgbm-dev libinput-dev libseat-dev libudev-dev libwayland-dev \
 libwayland-bin wayland-protocols libxkbcommon-dev libxkbcommon-x11-0 libgl1-mesa-dri \
 libgtk-3-0 libnss3 libasound2 libatk-bridge2.0-0 libdrm2 libx11-xcb1 \
 libxcomposite1 libxdamage1 libxrandr2 libcups2 jq pkg-config \
 && python3 -m venv /opt/python \
 && /opt/python/bin/pip install websockets==15.0.1 \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --create-home runner
ENV PATH="/opt/python/bin:${PATH}"
WORKDIR /work
RUN chown runner:runner /work
USER runner
COPY --chown=runner:runner . .
RUN pnpm install --frozen-lockfile
ENTRYPOINT ["node", "scripts/e2e/run.mjs"]
