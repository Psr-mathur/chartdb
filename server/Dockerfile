FROM node:24-alpine

WORKDIR /app

COPY server.mjs ./

ENV PORT=3001
ENV HOST=0.0.0.0
ENV DB_PATH=/data/chartdb.sqlite

VOLUME ["/data"]
EXPOSE 3001

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3001) + '/api/v1/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "server.mjs"]
