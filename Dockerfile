FROM node:20-slim

RUN apt-get update && apt-get install -y ffmpeg && \
    rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package*.json ./
RUN npm install && npx cloudflared bin install
COPY . .

EXPOSE 8080
CMD ["node", "bridge.js"]
