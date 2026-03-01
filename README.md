# Azurite Viewer

Dockerized file browser for Azurite Blob Storage with a FastAPI backend and a React + Material UI frontend.

## Quick start

1. Set the connection string for your Azurite instance:
   ```bash
   export AZURE_STORAGE_CONNECTION_STRING="DefaultEndpointsProtocol=http;AccountName=...;AccountKey=...;BlobEndpoint=http://YOUR_AZURITE_HOST:YOUR_PORT/devstoreaccount1;"
   ```
   If Azurite is running on the same machine as Azurite Viewer, use `host.docker.internal` as the host so the container can reach it:
   ```bash
   export AZURE_STORAGE_CONNECTION_STRING="DefaultEndpointsProtocol=http;AccountName=...;AccountKey=...;BlobEndpoint=http://host.docker.internal:10000/devstoreaccount1;"
   ```
   On Linux, `docker-compose.yml` already includes `extra_hosts` for `host.docker.internal`.
2. (Optional) Choose ports for the UI and API:
   ```bash
   export FRONTEND_PORT=8080
   export BACKEND_PORT=8000
   ```
3. Start the app container:
   ```bash
   docker compose up --build
   ```
4. Open the UI:
   - http://localhost:${FRONTEND_PORT:-8080}

Azurite should already be running at the host/port you configured.

## Configuration

- `AZURE_STORAGE_CONNECTION_STRING`: Connection string used by the backend (required at startup).
- `FRONTEND_PORT`: Host port for the UI (default `8080`).
- `BACKEND_PORT`: Host port for the API bound to localhost only (default `8000`).
- `CORS_ALLOW_ORIGINS`: Comma-separated origins allowed to call the API (default `http://localhost:8080,http://127.0.0.1:8080`).
- `CORS_ALLOW_ORIGIN_REGEX`: Optional regex override for allowed origins.

## UI features

- Browse containers, folders, and blobs.
- Create and delete containers.
- Upload files to the current container/prefix.
- Download blobs from the list.
- Live updates over WebSocket with a manual refresh button.

## API overview

- `GET /api/list?path=`
- `POST /api/upload?path=` (multipart `file`)
- `GET /api/download?path=`
- `POST /api/containers` (JSON body `{ "name": "container-name" }`)
- `DELETE /api/containers?name=container-name`
- `WS /api/ws` (real-time change notifications)
- `GET /api/health`

Paths are formatted like:
- `container-name/optional/prefix/`
- `container-name/optional/prefix/file.txt`
