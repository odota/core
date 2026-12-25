FROM node:24-alpine

WORKDIR /usr/src

COPY package.json package-lock.json /usr/src/

RUN npm ci

COPY . /usr/src

RUN npm run build

ENV PATH="/usr/src/node_modules/.bin:$PATH"

CMD ["npm", "start"]
