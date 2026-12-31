FROM node:24-alpine AS dev

WORKDIR /usr/src

COPY package.json package-lock.json /usr/src/

RUN npm ci

COPY . /usr/src

RUN npm run build

ENV PATH="/usr/src/node_modules/.bin:$PATH"

CMD ["node", "index.ts"]

FROM --platform=$BUILDPLATFORM node:24-alpine AS deps

WORKDIR /usr/src

COPY package.json package-lock.json /usr/src/

RUN npm ci --omit=dev

FROM node:24-alpine AS prod

WORKDIR /usr/src

COPY --from=deps /usr/src/node_modules /usr/src/node_modules
COPY . /usr/src

ENV PATH="/usr/src/node_modules/.bin:$PATH"

CMD ["node", "index.ts"]
