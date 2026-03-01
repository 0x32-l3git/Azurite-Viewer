FROM node:20-alpine AS frontend-build

# Build the frontend by installing deps then running the Vite build.

WORKDIR /frontend

COPY frontend/package.json frontend/package-lock.json* ./
RUN npm install

COPY frontend/ .
RUN npm run build

FROM python:3.12-slim

# Runtime image serves API via Uvicorn and static assets via nginx.

WORKDIR /app

RUN apt-get update \
  && apt-get install -y --no-install-recommends nginx supervisor \
  && rm -f /etc/nginx/sites-enabled/default \
  && rm -rf /var/lib/apt/lists/*

COPY backend/requirements.txt ./requirements.txt
RUN pip install --no-cache-dir -r requirements.txt

COPY backend/app ./app

COPY frontend/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=frontend-build /frontend/dist /usr/share/nginx/html

COPY supervisord.conf /etc/supervisor/conf.d/supervisord.conf

EXPOSE 80 8000

CMD ["supervisord", "-n", "-c", "/etc/supervisor/conf.d/supervisord.conf"]
