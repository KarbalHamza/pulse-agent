FROM node:18-alpine

RUN apk add --no-cache curl

WORKDIR /app

COPY package.json ./
RUN npm install --production

COPY . .

RUN mkdir -p /tmp/pulse/screenshots

EXPOSE 3000

CMD ["node", "src/app.js"]
