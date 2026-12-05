FROM node:22-bookworm

ARG TARGETARCH

ENV DEBIAN_FRONTEND=noninteractive
ENV ELECTRON_CACHE=/root/.cache/electron

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    xvfb \
    xauth \
    libgtk-3-0 \
    libnss3 \
    libasound2 \
    libgbm1 \
    libxss1 \
    libxtst6 \
    libnotify4 \
    libsecret-1-0 \
    libcups2 \
  && curl -fsSL "https://go.dev/dl/go1.25.0.linux-${TARGETARCH}.tar.gz" | tar -xz -C /usr/local \
  && rm -rf /var/lib/apt/lists/*

ENV PATH="/usr/local/go/bin:${PATH}"

WORKDIR /work

COPY desktop/package.json desktop/package-lock.json desktop/
COPY e2e/package.json e2e/package-lock.json e2e/
COPY server/go.mod server/

RUN npm ci --prefix desktop \
  && npm ci --prefix e2e \
  && cd server \
  && go mod download

COPY desktop desktop
COPY e2e e2e
COPY server server
COPY openspec openspec
COPY PRODUCT.md README.md .gitignore ./

RUN npm run build --prefix desktop

RUN npm run test:policy --prefix desktop \
  && chown -R node:node /work

WORKDIR /work/e2e

USER node

CMD ["xvfb-run", "-a", "npm", "test"]
