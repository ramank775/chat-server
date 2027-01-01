FROM node:26-alpine

ARG NODE_ENV=production
ENV NODE_ENV $NODE_ENV

WORKDIR /app

COPY package*.json /app
# local @vendor/* packages: npm ci links them
COPY vendors /app/vendors

RUN npm ci --ignore-scripts

COPY . /app/
# decision 322: `docker compose exec app vartalap status`
RUN ln -s /app/bin/vartalap.js /usr/local/bin/vartalap

# `/health` and `vartalap status` say which commit runs: no image without one
RUN node -e "if (!require('/app/libs/git-hash').GIT_HASH) throw new Error('no commit found: build from a git clone')"
