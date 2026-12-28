FROM node:22-alpine

WORKDIR /app
RUN addgroup -S appgroup && adduser -S appuser -G appgroup

COPY package.json ./
COPY src/ ./src/
COPY samples/ ./samples/

USER appuser

CMD ["node", "src/demo.mjs"]
