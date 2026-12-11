# Usado pelo Railway para publicar o site (servidor Node com a área do Financeiro).
# Não precisa mexer neste arquivo.
FROM node:20-alpine
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY . .
CMD ["node", "server.js"]
