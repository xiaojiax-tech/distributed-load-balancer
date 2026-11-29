FROM node:20-alpine

WORKDIR /app
ENV NODE_ENV=production

COPY package*.json ./
RUN npm ci --omit=dev || npm install --omit=dev

COPY tsconfig.json ./
COPY src ./src
COPY dashboard ./dashboard

USER node

EXPOSE 8080 8081 3001

CMD ["npm", "run", "start:lb"]
