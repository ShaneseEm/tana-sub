# Built from the repository root (see docker-compose.yml): the gateway is the API only; it applies the
# platform schema at start and uses the invoice logo, so those files are copied in next to it.
FROM node:20-alpine AS build
WORKDIR /app
COPY gateway/package*.json gateway/tsconfig.json ./
RUN npm ci
COPY gateway/src ./src
RUN npm run build

FROM node:20-alpine
WORKDIR /app
ENV NODE_ENV=production \
    CUSTOMER_DIR=/app/web/customer \
    SCHEMA_FILE=/app/platform/schema.sql \
    OVERDUE_FILE=/app/killbill/overdue.xml \
    LOGO_FILE=/app/web/portal/assets/logo.png
COPY gateway/package*.json ./
RUN npm ci --omit=dev
COPY --from=build /app/dist ./dist
COPY portal/assets ./web/portal/assets
COPY gateway/assets ./assets
COPY platform ./platform
COPY killbill/overdue.xml ./killbill/overdue.xml
USER node
EXPOSE 8000
CMD ["node", "dist/index.js"]
