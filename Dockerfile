# Tunako Drive: the Nest server and the built SPA in one image (`docker build -t ghcr.io/tunako-app/drive .`).
# Behind a TLS-intercepting proxy, trust its CA from outside this file (a throwaway build context with the CA
# copied in): never bake a proxy or a CA into the committed image.
# The build stage runs on the builder's own platform, never emulated: under QEMU, `npm ci` for arm64 died with
# "qemu: uncaught target signal 4 (Illegal instruction)" and the release hung. Its output is platform-free (Drive has
# no native module in its production dependencies), so only the final stage below is built per platform.
FROM --platform=$BUILDPLATFORM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.base.json tsconfig.json tsconfig.build.json ./
COPY src src
COPY web web
RUN npm run build
RUN npm prune --omit=dev

FROM node:24-alpine
# Tesseract for OCR of images (PDFs go through OCR_URL, Invoicerr's OCR engine). French and English by default.
RUN apk add --no-cache tesseract-ocr tesseract-ocr-data-fra tesseract-ocr-data-eng
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/dist dist
COPY --from=build /app/web/dist web/dist
COPY migrations migrations
COPY package.json .
USER node
EXPOSE 5103
# HOST defaults to 127.0.0.1 in the kit: a container must listen on all interfaces.
ENV HOST=0.0.0.0 PORT=5103
CMD ["node", "dist/main.js"]
