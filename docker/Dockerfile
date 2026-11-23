ARG NODE_VERSION=26.13.1
FROM node:${NODE_VERSION}-slim

WORKDIR /app
ENV NODE_ENV=production

COPY --chown=node:node package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --chown=node:node backend ./backend

USER node
ENV PORT=8080
EXPOSE 8080

CMD ["node", "backend/src/server.js"]
