# Stage 1: Build the React + Vite frontend
FROM node:20-slim AS frontend-build
WORKDIR /app/frontend
COPY frontend/package*.json ./
RUN npm ci
COPY frontend/ ./
ARG VITE_MAPBOX_TOKEN
ENV VITE_MAPBOX_TOKEN=$VITE_MAPBOX_TOKEN
RUN npm run build

# Stage 2: Install backend dependencies & run Express server
FROM node:20-slim
WORKDIR /app/backend
COPY backend/package*.json ./
RUN npm ci --omit=dev
COPY backend/ ./
COPY --from=frontend-build /app/frontend/dist /app/frontend/dist

# Pre-download and cache the quantized ResNet-50 model during image build
ENV HF_CACHE_DIR=/app/backend/.hf-cache
RUN node -e "import('./imageCheck.js').then(m => m.warmupClassifier())"

ENV NODE_ENV=production
EXPOSE 3000
CMD ["node", "index.js"]