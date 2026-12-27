# syntax=docker/dockerfile:1
FROM node:24-bookworm-slim

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3100 \
    DATA_DIR=/var/lib/sitedeck/data \
    SITES_DIR=/var/lib/sitedeck/sites \
    REPORT_TZ=Asia/Shanghai

# PHP CLI + common extensions for hosted .php sites.
# The panel itself only needs Node.js; PHP is optional but required for .php sites.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates \
      php-cli \
      php-curl \
      php-mbstring \
      php-gd \
      php-sqlite3 \
      php-mysql \
      php-xml \
      php-zip \
      php-intl \
      php-bcmath \
      passwd \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --system --no-create-home --shell /usr/sbin/nologin pc-php

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

COPY server.js ./
COPY lib ./lib
COPY views ./views
COPY LICENSE ./

RUN mkdir -p /var/lib/sitedeck/data /var/lib/sitedeck/sites \
 && chmod 755 /var/lib/sitedeck /var/lib/sitedeck/data /var/lib/sitedeck/sites

VOLUME ["/var/lib/sitedeck"]
EXPOSE 3100

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3100) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "server.js"]
