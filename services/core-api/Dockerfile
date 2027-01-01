# Build from the repository root: docker build -f services/core-api/Dockerfile -t sampmail-core-api .
FROM node:22-bookworm-slim AS build
WORKDIR /repo
COPY package.json package-lock.json* ./
COPY apps/cloud-web/package.json apps/cloud-web/
COPY packages/fluent-4d/package.json packages/fluent-4d/
COPY packages/sampguide/package.json packages/sampguide/
COPY packages/email-builder/package.json packages/email-builder/
COPY services/core-api/package.json services/core-api/
# package-lock.json from the repository fixes the versions; without it, npm picks the newest that package.json allows.
# On a slow or unsteady connection, try again. Finished downloads stay in the npm cache, also when the build fails, and
# "locked" makes the api and web builds take turns, so the second one reuses what the first one downloaded.
RUN --mount=type=cache,id=sampmail-npm,target=/root/.npm,sharing=locked \
  for try in 1 2 3 4 5 6 7 8 9 10; do \
    npm install -w @sampmail/core-api --prefer-offline --no-audit --no-fund --maxsockets=6 \
      --fetch-retries=3 --fetch-retry-mintimeout=2000 --fetch-retry-maxtimeout=20000 --fetch-timeout=60000 && exit 0; \
    echo "Download interrupted (attempt $try of 10). Trying again."; sleep 10; \
  done; exit 1
COPY services/core-api services/core-api
RUN npm run build -w @sampmail/core-api && npm prune --omit=dev -w @sampmail/core-api \
  && mkdir -p services/core-api/node_modules

FROM node:22-bookworm-slim
ENV NODE_ENV=production
# The server wizard: ssh-keygen/ssh/ssh-keyscan to reach new mail servers, ansible-playbook to set them up.
RUN apt-get -o Acquire::Retries=5 update && apt-get -o Acquire::Retries=5 install -y --no-install-recommends openssh-client ansible-core ca-certificates \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY infrastructure/ansible ./ansible
ENV PROVISION_PLAYBOOK_DIR=/app/ansible
# npm keeps shared packages in the root folder and any version only the API needs in the API's own. Node looks in /app
# first and then in /, so both are found.
COPY --from=build /repo/node_modules /node_modules
COPY --from=build /repo/services/core-api/node_modules ./node_modules
COPY --from=build /repo/services/core-api/dist ./dist
COPY --from=build /repo/services/core-api/migrations ./migrations
COPY --from=build /repo/services/core-api/package.json ./
# Mailbox backups (BACKUP_DIR): a volume mounted here starts out writable by the node user.
RUN mkdir -p /var/lib/sampmail/backups /var/lib/sampmail/mail-link && chown -R node:node /var/lib/sampmail
USER node
EXPOSE 4000
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||4000)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "dist/src/main.js"]
