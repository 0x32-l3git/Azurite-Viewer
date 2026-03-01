import asyncio
import json
import logging
import os
import re
import tempfile
import time
import uuid
import zipfile
from collections import Counter
from threading import Lock
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional, Set

from azure.core.exceptions import (
    AzureError,
    ClientAuthenticationError,
    HttpResponseError,
    ResourceExistsError,
    ResourceNotFoundError,
    ServiceRequestError,
)
from azure.storage.blob import BlobServiceClient
from fastapi import (
    Body,
    FastAPI,
    File,
    HTTPException,
    Query,
    Request,
    UploadFile,
    WebSocket,
    WebSocketDisconnect,
)
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, PlainTextResponse, StreamingResponse

# FastAPI app instance used to register routes and middleware.
app = FastAPI(title="Azurite Viewer")

# Default limits keep large requests bounded while allowing overrides via env.
MAX_UPLOAD_BYTES = int(os.getenv("MAX_UPLOAD_BYTES", str(100 * 1024 * 1024)))
MAX_ZIP_BYTES = int(os.getenv("MAX_ZIP_BYTES", str(250 * 1024 * 1024)))
REQUEST_TIMEOUT_SECONDS = float(os.getenv("REQUEST_TIMEOUT_SECONDS", "30"))
LIST_PAGE_DEFAULT = int(os.getenv("LIST_PAGE_DEFAULT", "200"))
LIST_PAGE_MAX = int(os.getenv("LIST_PAGE_MAX", "1000"))
DOWNLOAD_CHUNK_SIZE = int(os.getenv("DOWNLOAD_CHUNK_SIZE", str(4 * 1024 * 1024)))
MAX_ITEMS_PER_BATCH = int(os.getenv("MAX_ITEMS_PER_BATCH", "1000"))
DEFAULT_CORS_ORIGINS = "http://localhost:8080,http://127.0.0.1:8080"
CONTAINER_NAME_RE = re.compile(r"^(?!.*--)[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])$")
AZURE_STORAGE_CONNECTION_STRING_ENV = "AZURE_STORAGE_CONNECTION_STRING"
CORS_ALLOW_ORIGINS = [
    origin.strip()
    for origin in os.getenv("CORS_ALLOW_ORIGINS", DEFAULT_CORS_ORIGINS).split(",")
    if origin.strip()
]
CORS_ALLOW_ORIGIN_REGEX = os.getenv("CORS_ALLOW_ORIGIN_REGEX")

# A dedicated logger makes it easy to filter Azurite Viewer output.
logger = logging.getLogger("azurite_viewer")
logging.basicConfig(level=os.getenv("LOG_LEVEL", "INFO"))

# Simple in-memory metrics capture request throughput without extra deps.
_metrics_lock = Lock()
_metrics_counts = Counter()
_metrics_status = Counter()
_metrics_latency_ms_total = 0.0
_ws_clients: Set[WebSocket] = set()
_ws_clients_lock = asyncio.Lock()
_main_event_loop: Optional[asyncio.AbstractEventLoop] = None
_blob_service: Optional[BlobServiceClient] = None

# CORS defaults are restricted to local UI origins; override via env when needed.
app.add_middleware(
    CORSMiddleware,
    allow_origins=CORS_ALLOW_ORIGINS,
    allow_origin_regex=CORS_ALLOW_ORIGIN_REGEX,
    allow_credentials=False,
    allow_methods=["GET", "POST", "DELETE", "OPTIONS"],
    allow_headers=["Authorization", "Content-Type", "X-Request-Id"],
)


def error_payload(code: str, message: str, request_id: Optional[str]) -> Dict[str, Any]:
    # A consistent error shape helps clients map failures to UI messages.
    payload: Dict[str, Any] = {"error": {"code": code, "message": message}}
    if request_id:
        payload["error"]["request_id"] = request_id
    return payload


def api_error(status_code: int, code: str, message: str) -> HTTPException:
    # Wrap error metadata in an HTTPException so the handler can format it.
    return HTTPException(status_code=status_code, detail={"code": code, "message": message})


def validate_container_name(name: str) -> bool:
    # Keep server-side validation aligned with Azure container naming constraints.
    return bool(CONTAINER_NAME_RE.fullmatch(name))


def sanitize_upload_filename(filename: str) -> str:
    # Strip any path segments to avoid writing unintended blob names.
    normalized = filename.replace("\\", "/").split("/")[-1].strip()
    if not normalized or normalized in {".", ".."}:
        raise api_error(400, "bad_request", "Invalid filename")
    return normalized


def sanitize_zip_entry_name(entry_name: str) -> str:
    # Prevent zip-slip style paths by normalizing traversal and absolute names.
    cleaned = entry_name.replace("\\", "/").lstrip("/")
    if not cleaned:
        raise api_error(400, "bad_request", "Invalid zip entry")
    parts: List[str] = []
    for part in cleaned.split("/"):
        if part in {"", "."}:
            continue
        if part == "..":
            part = "__"
        parts.append(part)
    if not parts:
        raise api_error(400, "bad_request", "Invalid zip entry")
    return "/".join(parts)


def safe_download_filename(blob_name: str) -> str:
    # Sanitize response filename to avoid header injection edge cases.
    candidate = os.path.basename(blob_name).replace('"', "").replace("\n", "").replace("\r", "")
    return candidate or "download.bin"


class SizeLimitedWriter:
    # File-like wrapper that enforces a hard upper bound on bytes written.
    def __init__(self, fileobj, max_bytes: int) -> None:
        self._file = fileobj
        self._max = max_bytes
        self._bytes = 0

    def write(self, data: bytes) -> int:
        # Track cumulative size and reject as soon as the limit is exceeded.
        self._bytes += len(data)
        if self._bytes > self._max:
            raise api_error(413, "payload_too_large", "Zip exceeds server limit")
        return self._file.write(data)

    def tell(self) -> int:
        # ZipFile expects tell() to reflect the current cursor position.
        return self._file.tell()

    def seek(self, offset: int, whence: int = 0) -> int:
        # ZipFile uses seek() to back-patch headers during finalization.
        return self._file.seek(offset, whence)

    def flush(self) -> None:
        # Flush is called by ZipFile when writing central directory records.
        self._file.flush()

    def close(self) -> None:
        # Allow explicit cleanup when the temp file is no longer needed.
        self._file.close()


async def broadcast_change_event(payload: Dict[str, Any]) -> None:
    # Push a single change notification to all connected websocket clients.
    async with _ws_clients_lock:
        clients = list(_ws_clients)
    disconnected: List[WebSocket] = []
    for ws in clients:
        try:
            await ws.send_json(payload)
        except Exception:
            disconnected.append(ws)
    if disconnected:
        async with _ws_clients_lock:
            for ws in disconnected:
                _ws_clients.discard(ws)


def emit_change_event(container: str, operation: str, path: str = "") -> None:
    # Schedule broadcasts on the main event loop from sync route handlers.
    if not _main_event_loop:
        return
    payload = {
        "type": "data_changed",
        "operation": operation,
        "container": container,
        "path": path.strip("/"),
        "updated": now_iso(),
    }
    try:
        _main_event_loop.call_soon_threadsafe(
            asyncio.create_task, broadcast_change_event(payload)
        )
    except RuntimeError:
        logger.warning("socket_broadcast_skipped", extra={"reason": "event_loop_unavailable"})


@app.exception_handler(HTTPException)
async def http_exception_handler(request: Request, exc: HTTPException) -> JSONResponse:
    # Normalize all HTTPException payloads into the shared error format.
    request_id = getattr(request.state, "request_id", None)
    detail = exc.detail
    if isinstance(detail, dict):
        code = detail.get("code", "error")
        message = detail.get("message", "Request failed")
    else:
        code = "error"
        message = str(detail)
    response = JSONResponse(
        status_code=exc.status_code,
        content=error_payload(code, message, request_id),
    )
    if request_id:
        response.headers["X-Request-Id"] = request_id
    return response


@app.exception_handler(Exception)
async def unhandled_exception_handler(request: Request, exc: Exception) -> JSONResponse:
    # Provide a clear, consistent 500 response while logging the exception.
    request_id = getattr(request.state, "request_id", None)
    logger.exception("unhandled_exception", extra={"request_id": request_id})
    response = JSONResponse(
        status_code=500,
        content=error_payload("internal_error", "Internal server error", request_id),
    )
    if request_id:
        response.headers["X-Request-Id"] = request_id
    return response


@app.middleware("http")
async def request_metrics_and_timeout(request: Request, call_next):
    # Assign a request id early so all logs and responses share a common key.
    request_id = request.headers.get("X-Request-Id") or uuid.uuid4().hex
    request.state.request_id = request_id
    start = time.perf_counter()
    response = None
    global _metrics_latency_ms_total

    # Track in-flight requests for quick health and capacity checks.
    with _metrics_lock:
        _metrics_counts["requests_in_flight"] += 1

    try:
        # Enforce a global timeout so slow blob operations can't hang forever.
        response = await asyncio.wait_for(
            call_next(request),
            timeout=REQUEST_TIMEOUT_SECONDS,
        )
    except asyncio.TimeoutError:
        response = JSONResponse(
            status_code=504,
            content=error_payload("timeout", "Request timed out", request_id),
        )
    finally:
        # Update counters regardless of success, then log a structured line.
        elapsed_ms = (time.perf_counter() - start) * 1000
        status_code = getattr(response, "status_code", 500)
        with _metrics_lock:
            _metrics_counts["requests_total"] += 1
            _metrics_counts["requests_in_flight"] -= 1
            _metrics_latency_ms_total += elapsed_ms
            _metrics_status[str(status_code)] += 1
            if status_code >= 400:
                _metrics_counts["requests_error_total"] += 1

        logger.info(
            json.dumps(
                {
                    "event": "request_complete",
                    "request_id": request_id,
                    "method": request.method,
                    "path": request.url.path,
                    "query": str(request.url.query),
                    "container": getattr(request.state, "container", None),
                    "prefix": getattr(request.state, "prefix", None),
                    "resource_path": getattr(request.state, "path", None),
                    "status_code": status_code,
                    "latency_ms": round(elapsed_ms, 2),
                }
            )
        )

    response.headers["X-Request-Id"] = request_id
    return response


def create_blob_service_from_env() -> BlobServiceClient:
    # Fail fast when required storage configuration is missing or invalid.
    conn = (os.getenv(AZURE_STORAGE_CONNECTION_STRING_ENV) or "").strip()
    if not conn:
        raise RuntimeError(
            f"Missing required environment variable: {AZURE_STORAGE_CONNECTION_STRING_ENV}"
        )
    try:
        return BlobServiceClient.from_connection_string(conn)
    except Exception as exc:
        raise RuntimeError(
            f"Invalid environment variable: {AZURE_STORAGE_CONNECTION_STRING_ENV}"
        ) from exc


def get_blob_service() -> BlobServiceClient:
    global _blob_service
    if _blob_service is None:
        _blob_service = create_blob_service_from_env()
    return _blob_service


def split_path(path: str) -> (Optional[str], str):
    # Strip leading/trailing slashes, then split once so the rest becomes the prefix.
    cleaned = path.strip("/")
    # Empty input means "list containers" so no container/prefix can be derived.
    if not cleaned:
        return None, ""
    # Split at the first slash so container is always index 0.
    parts = cleaned.split("/", 1)
    container = parts[0]
    # If there's no remainder, prefix is empty (container root).
    prefix = parts[1] if len(parts) > 1 else ""
    # Normalize to folder-style prefixes to keep downstream comparisons consistent.
    if prefix and not prefix.endswith("/"):
        prefix = f"{prefix}/"
    return container, prefix


def now_iso() -> str:
    # Generate an RFC 3339-ish timestamp using UTC so clients can sort by time.
    return datetime.now(timezone.utc).isoformat()


def ensure_container(service: BlobServiceClient, container: str) -> None:
    # Ask the service for container properties; missing containers raise 404.
    container_client = service.get_container_client(container)
    try:
        # This call is cheap and acts as an existence check.
        container_client.get_container_properties()
    except ResourceNotFoundError:
        raise api_error(404, "not_found", "Container not found")
    except AzureError as exc:
        raise api_error(502, "azure_error", str(exc))


def ensure_prefix(prefix: str) -> str:
    # Normalize prefixes to a folder-style string ending with "/" when non-empty.
    if not prefix:
        return ""
    # Ensure all folder prefixes compare consistently.
    return prefix if prefix.endswith("/") else f"{prefix}/"


def parent_prefix(name: str) -> str:
    # Split on the last slash to return the directory portion plus a trailing slash.
    cleaned = name.strip("/")
    # No slash means no parent directory.
    if "/" not in cleaned:
        return ""
    # rsplit keeps everything before the last "/" as the parent.
    parent = cleaned.rsplit("/", 1)[0]
    return f"{parent}/" if parent else ""


def copy_blob(source_client, dest_client) -> None:
    # Start async copy then poll properties until success or failure.
    # Azure copy is async; we initiate then poll status to avoid returning early.
    dest_client.start_copy_from_url(source_client.url)
    for _ in range(60):
        props = dest_client.get_blob_properties()
        status = props.copy.status
        # Exit as soon as the server marks the copy successful.
        if status == "success":
            return
        if status in {"failed", "aborted"}:
            raise api_error(500, "copy_failed", "Copy failed")
        # Small sleep to avoid tight polling loops.
        time.sleep(0.1)
    raise api_error(504, "timeout", "Copy timed out")


@app.on_event("startup")
async def on_startup() -> None:
    # Capture the main event loop and initialize required storage client config.
    global _main_event_loop, _blob_service
    _main_event_loop = asyncio.get_running_loop()
    _blob_service = create_blob_service_from_env()


@app.websocket("/api/ws")
async def websocket_updates(websocket: WebSocket) -> None:
    # Keep a lightweight websocket open for live data-change notifications.
    await websocket.accept()
    async with _ws_clients_lock:
        _ws_clients.add(websocket)
    await websocket.send_json({"type": "connected", "updated": now_iso()})
    try:
        while True:
            # We only need to detect disconnects; payload content is ignored.
            await websocket.receive()
    except WebSocketDisconnect:
        pass
    finally:
        async with _ws_clients_lock:
            _ws_clients.discard(websocket)


# Health check endpoint returns a server-side timestamp and status string.
@app.get("/api/health")
def health() -> Dict[str, str]:
    return {"status": "ok", "time": now_iso()}


# List containers or container contents by walking blobs with a prefix/delimiter.
@app.get("/api/list")
def list_items(
    request: Request,
    path: str = Query(""),
    recursive: bool = Query(False),
    limit: int = Query(LIST_PAGE_DEFAULT, ge=1, le=LIST_PAGE_MAX),
    continuation: Optional[str] = Query(None),
) -> Dict[str, Any]:
    service = get_blob_service()
    container, prefix = split_path(path)
    request.state.container = container
    request.state.prefix = prefix
    request.state.path = path.strip("/")

    if not container:
        # Without a container, return the top-level container list.
        try:
            # Azure's continuation token is opaque, so we pass it through unchanged.
            pager = service.list_containers(results_per_page=limit).by_page(
                continuation_token=continuation
            )
            page = next(pager, [])
            containers = [c["name"] for c in page]
            next_token = getattr(page, "continuation_token", None)
        except AzureError as exc:
            raise api_error(502, "azure_error", str(exc))
        return {
            "path": "",
            "type": "containers",
            "containers": sorted(containers),
            "folders": [],
            "files": [],
            "continuation": next_token,
            "limit": limit,
            "updated": now_iso(),
        }

    container_client = service.get_container_client(container)
    try:
        # Validate container exists before listing blobs.
        container_client.get_container_properties()
    except ResourceNotFoundError:
        raise api_error(404, "not_found", "Container not found")
    except AzureError as exc:
        raise api_error(502, "azure_error", str(exc))

    folders: List[Dict[str, Any]] = []
    files: List[Dict[str, Any]] = []
    next_token: Optional[str] = None

    if recursive:
        # Recursive listing pulls all blobs under the prefix.
        # We only fetch a single page so callers can paginate large containers.
        pager = container_client.list_blobs(
            name_starts_with=prefix, results_per_page=limit
        ).by_page(continuation_token=continuation)
        page = next(pager, [])
        next_token = getattr(page, "continuation_token", None)
        folder_set = set()
        for item in page:
            if not hasattr(item, "name"):
                continue
            if item.name == prefix or item.name.endswith("/"):
                continue
            # File entries are direct blob items.
            files.append(
                {
                    "name": item.name,
                    "size": item.size,
                    "content_type": getattr(item, "content_settings", None)
                    and item.content_settings.content_type,
                    "updated": item.last_modified.isoformat()
                    if item.last_modified
                    else None,
                }
            )
            # Derive folder entries from blob paths so pagination stays bounded.
            relative = item.name[len(prefix):] if prefix and item.name.startswith(prefix) else item.name
            if "/" in relative:
                folder = relative.split("/", 1)[0]
                folder_set.add(f"{prefix}{folder}/" if prefix else f"{folder}/")
        folders.extend({"name": name, "updated": None} for name in sorted(folder_set))
    else:
        # Non-recursive listing shows folders and files at the current level only.
        # walk_blobs already groups virtual folders, so pagination aligns with UI expectations.
        pager = container_client.walk_blobs(
            name_starts_with=prefix,
            delimiter="/",
            results_per_page=limit,
        ).by_page(continuation_token=continuation)
        page = next(pager, [])
        next_token = getattr(page, "continuation_token", None)
        for item in page:
            if hasattr(item, "name") and item.name.endswith("/"):
                if item.name == prefix:
                    continue
                folders.append({"name": item.name, "updated": None})
                continue
            if hasattr(item, "name"):
                if item.name == prefix:
                    continue
                files.append(
                    {
                        "name": item.name,
                        "size": item.size,
                        "content_type": getattr(item, "content_settings", None)
                        and item.content_settings.content_type,
                        "updated": item.last_modified.isoformat()
                        if item.last_modified
                        else None,
                    }
                )

    return {
        "path": path.strip("/"),
        "type": "items",
        "container": container,
        "prefix": prefix,
        "folders": sorted(folders, key=lambda f: f["name"]),
        "files": sorted(files, key=lambda f: f["name"]),
        "continuation": next_token,
        "limit": limit,
        "updated": now_iso(),
    }


# Create a container via the Azure SDK with server-side name validation.
@app.post("/api/containers")
def create_container(request: Request, payload: Dict[str, str] = Body(...)) -> Dict[str, Any]:
    raw_name = payload.get("name")
    if not isinstance(raw_name, str):
        raise api_error(400, "bad_request", "Container name is required")
    name = raw_name.strip()
    if not name:
        raise api_error(400, "bad_request", "Container name is required")
    if not validate_container_name(name):
        raise api_error(
            400,
            "bad_request",
            "Container name must be 3-63 chars, lowercase letters/numbers/hyphens, and no consecutive '--'",
        )
    request.state.container = name

    service = get_blob_service()
    try:
        # Azure SDK throws if the name is invalid or already exists.
        service.create_container(name)
    except ResourceExistsError:
        raise api_error(409, "conflict", "Container already exists")
    except ClientAuthenticationError as exc:
        raise api_error(502, "azure_auth_error", str(exc))
    except (HttpResponseError, ServiceRequestError, AzureError) as exc:
        raise api_error(502, "azure_error", str(exc))

    emit_change_event(name, "container_created", name)
    return {"container": name, "updated": now_iso()}


# Delete a container via the Azure SDK; missing containers become 404s.
@app.delete("/api/containers")
def delete_container(request: Request, name: str = Query("")) -> Dict[str, Any]:
    container = name.strip()
    if not container:
        raise api_error(400, "bad_request", "Container name is required")
    if not validate_container_name(container):
        raise api_error(400, "bad_request", "Invalid container name")
    request.state.container = container

    service = get_blob_service()
    try:
        # The delete operation removes the container and all blobs under it.
        service.delete_container(container)
    except ResourceNotFoundError:
        raise api_error(404, "not_found", "Container not found")
    except (HttpResponseError, ServiceRequestError, ClientAuthenticationError) as exc:
        raise api_error(502, "azure_error", str(exc))

    emit_change_event(container, "container_deleted", container)
    return {"deleted": container, "updated": now_iso()}


# Upload a single file by streaming its contents to a blob client.
@app.post("/api/upload")
def upload_file(
    request: Request,
    path: str = Query(""),
    file: UploadFile = File(...),
) -> Dict[str, Any]:
    container, prefix = split_path(path)
    if not container:
        raise api_error(400, "bad_request", "Path must include a container")
    request.state.container = container
    request.state.prefix = prefix
    request.state.path = path.strip("/")

    filename = sanitize_upload_filename(file.filename or "upload.bin")
    # Blob name is prefix + filename, so folders are implied by the name.
    blob_name = f"{prefix}{filename}"

    service = get_blob_service()
    container_client = service.get_container_client(container)
    try:
        container_client.get_container_properties()
    except ResourceNotFoundError:
        raise api_error(404, "not_found", "Container not found")
    except AzureError as exc:
        raise api_error(502, "azure_error", str(exc))

    # Reject oversized uploads early using headers, then verify the staged file.
    content_length = request.headers.get("content-length")
    if content_length:
        try:
            if int(content_length) > MAX_UPLOAD_BYTES:
                raise api_error(413, "payload_too_large", "Upload exceeds server limit")
        except ValueError:
            pass
    # Attempt a size check via seek; reject large uploads before transfer.
    try:
        file.file.seek(0, os.SEEK_END)
        size = file.file.tell()
        file.file.seek(0)
    except (OSError, AttributeError):
        size = None
    if size is not None and size > MAX_UPLOAD_BYTES:
        raise api_error(413, "payload_too_large", "Upload exceeds server limit")

    blob_client = service.get_blob_client(container=container, blob=blob_name)
    # Stream the file directly into Azure storage; overwrite for idempotency.
    try:
        blob_client.upload_blob(file.file, overwrite=True)
    except (HttpResponseError, ServiceRequestError, ClientAuthenticationError) as exc:
        raise api_error(502, "azure_error", str(exc))

    emit_change_event(container, "item_uploaded", blob_name)
    return {
        "uploaded": blob_name,
        "container": container,
        "updated": now_iso(),
    }


# Create a folder marker by uploading an empty blob whose name ends with "/".
@app.post("/api/folders")
def create_folder(
    request: Request,
    path: str = Query(""),
    payload: Dict[str, str] = Body(...),
) -> Dict[str, Any]:
    container, prefix = split_path(path)
    if not container:
        raise api_error(400, "bad_request", "Path must include a container")
    raw_name = payload.get("name")
    if not isinstance(raw_name, str):
        raise api_error(400, "bad_request", "Folder name is required")
    name = raw_name.strip().strip("/")
    if not name:
        raise api_error(400, "bad_request", "Folder name is required")
    if "/" in name:
        raise api_error(400, "bad_request", "Folder name cannot include '/'")

    service = get_blob_service()
    ensure_container(service, container)
    request.state.container = container
    request.state.prefix = prefix
    request.state.path = path.strip("/")

    # Azure Blob Storage doesn't have real folders; an empty blob with "/" simulates one.
    folder_name = f"{prefix}{name}/"
    blob_client = service.get_blob_client(container=container, blob=folder_name)
    try:
        blob_client.upload_blob(b"", overwrite=True)
    except (HttpResponseError, ServiceRequestError, ClientAuthenticationError) as exc:
        raise api_error(502, "azure_error", str(exc))
    emit_change_event(container, "folder_created", folder_name)
    return {"folder": folder_name, "container": container, "updated": now_iso()}


# Delete items by iterating blobs; folder deletes expand into a prefix scan.
@app.post("/api/items/delete")
def delete_items(request: Request, payload: Dict[str, Any] = Body(...)) -> Dict[str, Any]:
    container = (payload.get("container") or "").strip()
    items = payload.get("items") or []
    if not container:
        raise api_error(400, "bad_request", "Container is required")
    if not isinstance(items, list) or not items:
        raise api_error(400, "bad_request", "Items are required")
    if len(items) > MAX_ITEMS_PER_BATCH:
        raise api_error(400, "bad_request", "Too many items in one request")
    request.state.container = container

    service = get_blob_service()
    ensure_container(service, container)
    container_client = service.get_container_client(container)

    deleted: List[str] = []
    for name in items:
        if not isinstance(name, str):
            raise api_error(400, "bad_request", "Each item must be a string")
        item = name.strip("/")
        if not item:
            continue
        if name.endswith("/"):
            # Folder delete expands to all blobs with the folder prefix.
            prefix = f"{item}/"
            for blob in container_client.list_blobs(name_starts_with=prefix):
                try:
                    container_client.delete_blob(blob.name)
                    deleted.append(blob.name)
                except (HttpResponseError, ServiceRequestError, ClientAuthenticationError) as exc:
                    raise api_error(502, "azure_error", str(exc))
        else:
            # File delete targets a single blob.
            try:
                container_client.delete_blob(item)
                deleted.append(item)
            except (HttpResponseError, ServiceRequestError, ClientAuthenticationError) as exc:
                raise api_error(502, "azure_error", str(exc))

    if deleted:
        emit_change_event(container, "items_deleted", deleted[0])
    return {"deleted": deleted, "updated": now_iso()}


# Move items by copy-then-delete since blobs do not support server-side moves.
@app.post("/api/items/move")
def move_items(request: Request, payload: Dict[str, Any] = Body(...)) -> Dict[str, Any]:
    container = (payload.get("container") or "").strip()
    items = payload.get("items") or []
    raw_destination = payload.get("destination")
    if raw_destination is None:
        raw_destination = ""
    if not isinstance(raw_destination, str):
        raise api_error(400, "bad_request", "Destination must be a string")
    destination = ensure_prefix(raw_destination.strip())
    if not container:
        raise api_error(400, "bad_request", "Container is required")
    if not isinstance(items, list) or not items:
        raise api_error(400, "bad_request", "Items are required")
    if len(items) > MAX_ITEMS_PER_BATCH:
        raise api_error(400, "bad_request", "Too many items in one request")
    request.state.container = container

    service = get_blob_service()
    ensure_container(service, container)
    container_client = service.get_container_client(container)

    moved: List[Dict[str, str]] = []
    for name in items:
        if not isinstance(name, str):
            raise api_error(400, "bad_request", "Each item must be a string")
        raw_name = name.strip()
        if not raw_name:
            continue
        is_folder = raw_name.endswith("/")
        # Compute the base name to append to the destination prefix.
        source_name = raw_name.strip("/")
        base = source_name.rsplit("/", 1)[-1]
        target_name = f"{destination}{base}"
        if is_folder:
            target_name = f"{target_name}/"
        if target_name == raw_name:
            continue
        if is_folder and destination.startswith(raw_name):
            raise api_error(400, "bad_request", "Cannot move a folder into itself")

        if is_folder:
            # Folder move copies each blob under the prefix, then deletes source blobs.
            source_prefix = f"{source_name}/"
            target_prefix = target_name
            for blob in container_client.list_blobs(name_starts_with=source_prefix):
                suffix = blob.name[len(source_prefix):]
                dest_blob = f"{target_prefix}{suffix}"
                source_client = service.get_blob_client(container=container, blob=blob.name)
                dest_client = service.get_blob_client(container=container, blob=dest_blob)
                copy_blob(source_client, dest_client)
                container_client.delete_blob(blob.name)
        else:
            # File move is a single copy then delete.
            source_client = service.get_blob_client(container=container, blob=source_name)
            dest_client = service.get_blob_client(container=container, blob=target_name)
            copy_blob(source_client, dest_client)
            container_client.delete_blob(source_name)

        moved.append({"from": raw_name, "to": target_name})

    if moved:
        emit_change_event(container, "items_moved", moved[0]["to"])
    return {"moved": moved, "updated": now_iso()}


# Rename is a move with a new target name within the same parent prefix.
@app.post("/api/items/rename")
def rename_item(request: Request, payload: Dict[str, Any] = Body(...)) -> Dict[str, Any]:
    raw_container = payload.get("container")
    raw_name = payload.get("name")
    raw_new_name = payload.get("new_name")
    if not isinstance(raw_container, str):
        raise api_error(400, "bad_request", "Container is required")
    if not isinstance(raw_name, str):
        raise api_error(400, "bad_request", "Name is required")
    if not isinstance(raw_new_name, str):
        raise api_error(400, "bad_request", "New name is required")
    container = raw_container.strip()
    name = raw_name.strip()
    new_name = raw_new_name.strip().strip("/")
    if not container:
        raise api_error(400, "bad_request", "Container is required")
    if not name:
        raise api_error(400, "bad_request", "Name is required")
    if not new_name:
        raise api_error(400, "bad_request", "New name is required")
    if "/" in new_name:
        raise api_error(400, "bad_request", "New name cannot include '/'")
    request.state.container = container

    service = get_blob_service()
    ensure_container(service, container)
    container_client = service.get_container_client(container)

    is_folder = name.endswith("/")
    current_name = name.strip("/")
    # Keep parent folder and swap only the leaf segment.
    prefix = parent_prefix(current_name)
    target_name = f"{prefix}{new_name}"
    if is_folder:
        target_name = f"{target_name}/"
    if target_name == name:
        return {"renamed": {"from": name, "to": target_name}, "updated": now_iso()}
    if is_folder and target_name.startswith(name):
        raise api_error(400, "bad_request", "Cannot rename a folder into itself")

    if is_folder:
        # Folder rename mirrors the move logic with a new prefix.
        source_prefix = f"{current_name}/"
        target_prefix = target_name
        for blob in container_client.list_blobs(name_starts_with=source_prefix):
            suffix = blob.name[len(source_prefix):]
            dest_blob = f"{target_prefix}{suffix}"
            source_client = service.get_blob_client(container=container, blob=blob.name)
            dest_client = service.get_blob_client(container=container, blob=dest_blob)
            copy_blob(source_client, dest_client)
            container_client.delete_blob(blob.name)
    else:
        # File rename is a copy-delete cycle.
        source_client = service.get_blob_client(container=container, blob=current_name)
        dest_client = service.get_blob_client(container=container, blob=target_name)
        copy_blob(source_client, dest_client)
        container_client.delete_blob(current_name)

    emit_change_event(container, "item_renamed", target_name)
    return {"renamed": {"from": name, "to": target_name}, "updated": now_iso()}


# Download multiple items by reading blobs into a zip buffer in memory.
@app.post("/api/download-zip")
def download_zip(request: Request, payload: Dict[str, Any] = Body(...)) -> StreamingResponse:
    container = (payload.get("container") or "").strip()
    items = payload.get("items") or []
    base_prefix = (payload.get("base_prefix") or "").strip().lstrip("/")
    if base_prefix and not base_prefix.endswith("/"):
        base_prefix = f"{base_prefix}/"
    if not container:
        raise api_error(400, "bad_request", "Container is required")
    if not isinstance(items, list) or not items:
        raise api_error(400, "bad_request", "Items are required")
    if len(items) > MAX_ITEMS_PER_BATCH:
        raise api_error(400, "bad_request", "Too many items in one request")
    request.state.container = container

    service = get_blob_service()
    ensure_container(service, container)
    container_client = service.get_container_client(container)

    # Build the zip in a spooled temp file to avoid large in-memory buffers.
    spool = tempfile.SpooledTemporaryFile(max_size=MAX_ZIP_BYTES, mode="w+b")
    writer = SizeLimitedWriter(spool, MAX_ZIP_BYTES)
    with zipfile.ZipFile(writer, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        for name in items:
            if not isinstance(name, str):
                raise api_error(400, "bad_request", "Each item must be a string")
            raw_name = name.strip()
            if not raw_name:
                continue
            if raw_name.endswith("/"):
                # Folder download expands to all blobs with that prefix.
                prefix = f"{raw_name.strip('/')}/"
                for blob in container_client.list_blobs(name_starts_with=prefix):
                    blob_name = blob.name
                    if base_prefix and blob_name.startswith(base_prefix):
                        entry_name = blob_name[len(base_prefix):]
                    else:
                        entry_name = blob_name
                    if not entry_name:
                        continue
                    safe_entry_name = sanitize_zip_entry_name(entry_name)
                    # Stream blob bytes into the zip entry without loading all data.
                    source_client = service.get_blob_client(container=container, blob=blob_name)
                    try:
                        downloader = source_client.download_blob()
                    except ResourceNotFoundError:
                        raise api_error(404, "not_found", "Blob not found")
                    except (HttpResponseError, ServiceRequestError, ClientAuthenticationError) as exc:
                        raise api_error(502, "azure_error", str(exc))
                    with archive.open(safe_entry_name, "w") as entry:
                        for chunk in downloader.chunks():
                            entry.write(chunk)
            else:
                # File download writes a single entry, optionally trimming base_prefix.
                blob_name = raw_name.strip("/")
                if base_prefix and blob_name.startswith(base_prefix):
                    entry_name = blob_name[len(base_prefix):]
                else:
                    entry_name = blob_name
                safe_entry_name = sanitize_zip_entry_name(entry_name)
                source_client = service.get_blob_client(container=container, blob=blob_name)
                try:
                    downloader = source_client.download_blob()
                except ResourceNotFoundError:
                    raise api_error(404, "not_found", "Blob not found")
                except (HttpResponseError, ServiceRequestError, ClientAuthenticationError) as exc:
                    raise api_error(502, "azure_error", str(exc))
                with archive.open(safe_entry_name, "w") as entry:
                    for chunk in downloader.chunks():
                        entry.write(chunk)

    # Reset buffer position so StreamingResponse reads from the beginning.
    spool.seek(0)
    headers = {"Content-Disposition": "attachment; filename=\"download.zip\""}
    return StreamingResponse(spool, headers=headers, media_type="application/zip")


# Stream a single blob using the SDK chunk iterator for response body.
@app.get("/api/download")
def download_file(request: Request, path: str = Query("")) -> StreamingResponse:
    container, prefix = split_path(path)
    if not container or not prefix:
        raise api_error(400, "bad_request", "Path must include a file")
    request.state.container = container
    request.state.prefix = prefix

    # prefix holds the full blob path when split_path is used for files.
    blob_name = prefix.rstrip("/")
    service = get_blob_service()
    blob_client = service.get_blob_client(container=container, blob=blob_name)

    try:
        # download_blob returns a stream-like downloader for chunked responses.
        downloader = blob_client.download_blob()
    except ResourceNotFoundError:
        raise api_error(404, "not_found", "Blob not found")
    except (HttpResponseError, ServiceRequestError, ClientAuthenticationError) as exc:
        raise api_error(502, "azure_error", str(exc))

    filename = safe_download_filename(blob_name)
    # chunks() yields an iterator so large files don't load into memory.
    headers = {"Content-Disposition": f"attachment; filename=\"{filename}\""}
    return StreamingResponse(
        downloader.chunks(),
        headers=headers,
        media_type="application/octet-stream",
    )


# Prometheus-style metrics endpoint for simple external scraping.
@app.get("/api/metrics")
def metrics() -> PlainTextResponse:
    with _metrics_lock:
        total = _metrics_counts.get("requests_total", 0)
        errors = _metrics_counts.get("requests_error_total", 0)
        inflight = _metrics_counts.get("requests_in_flight", 0)
        latency_total = _metrics_latency_ms_total
        status_counts = dict(_metrics_status)

    lines = [
        "# TYPE azurite_viewer_requests_total counter",
        f"azurite_viewer_requests_total {total}",
        "# TYPE azurite_viewer_requests_error_total counter",
        f"azurite_viewer_requests_error_total {errors}",
        "# TYPE azurite_viewer_requests_in_flight gauge",
        f"azurite_viewer_requests_in_flight {inflight}",
        "# TYPE azurite_viewer_request_latency_ms_total counter",
        f"azurite_viewer_request_latency_ms_total {latency_total}",
    ]
    for status, count in status_counts.items():
        lines.append(
            f'azurite_viewer_request_status_total{{status="{status}"}} {count}'
        )
    return PlainTextResponse("\n".join(lines) + "\n")
