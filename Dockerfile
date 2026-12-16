FROM node:22-bookworm-slim
WORKDIR /app
COPY package*.json ./
RUN npm install --omit=dev && npx playwright install --with-deps chromium
COPY index.js ./
COPY src ./src
ENV WEB_PORT=3102
EXPOSE 3102
VOLUME ["/app/data"]
CMD ["node", "index.js"]
