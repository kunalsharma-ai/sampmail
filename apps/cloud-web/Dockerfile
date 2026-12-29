# Build from the repository root:
#   docker build -f apps/cloud-web/Dockerfile --build-arg NEXT_PUBLIC_SAMPMAIL_API_URL=https://api.example.com -t sampmail-web .
# The API address is built into the web app, so build one image per deployment (Cloud, Core). With "same-origin" the app
# uses the API on its own address, and one image works anywhere the API is served beside it (docker-compose.yml does this).
FROM node:22-bookworm-slim AS build
WORKDIR /repo
COPY package.json package-lock.json ./
COPY apps/cloud-web/package.json apps/cloud-web/
COPY packages/fluent-4d/package.json packages/fluent-4d/
COPY packages/sampguide/package.json packages/sampguide/
COPY packages/email-builder/package.json packages/email-builder/
COPY services/core-api/package.json services/core-api/
RUN npm ci -w @sampmail/cloud-web
COPY packages packages
COPY apps/cloud-web apps/cloud-web
ARG NEXT_PUBLIC_SAMPMAIL_API_URL
RUN test -n "$NEXT_PUBLIC_SAMPMAIL_API_URL" || (echo "Set --build-arg NEXT_PUBLIC_SAMPMAIL_API_URL to the API's public https address, or to same-origin." && exit 1)
ENV NEXT_PUBLIC_SAMPMAIL_API_URL=$NEXT_PUBLIC_SAMPMAIL_API_URL NEXT_TELEMETRY_DISABLED=1
RUN npm run build -w @sampmail/cloud-web

# The web app is static files: any web server works. This image uses nginx.
FROM nginx:1.27-alpine
COPY apps/cloud-web/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /repo/apps/cloud-web/out /usr/share/nginx/html
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- http://127.0.0.1:8080/ >/dev/null || exit 1
