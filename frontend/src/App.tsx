import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AppBar,
  Box,
  Breadcrumbs,
  Button,
  Card,
  CardActionArea,
  CardContent,
  Checkbox,
  Chip,
  CircularProgress,
  Collapse,
  Container,
  Divider,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  IconButton,
  InputAdornment,
  MenuItem,
  Stack,
  TextField,
  Toolbar,
  Typography,
  useMediaQuery
} from "@mui/material";
import { ThemeProvider, createTheme } from "@mui/material/styles";
import RefreshIcon from "@mui/icons-material/Refresh";
import CloudUploadIcon from "@mui/icons-material/CloudUpload";
import DownloadIcon from "@mui/icons-material/Download";
import FolderIcon from "@mui/icons-material/Folder";
import FolderOpenIcon from "@mui/icons-material/FolderOpen";
import DeleteIcon from "@mui/icons-material/Delete";
import AddIcon from "@mui/icons-material/Add";
import CreateNewFolderIcon from "@mui/icons-material/CreateNewFolder";
import DriveFileMoveIcon from "@mui/icons-material/DriveFileMove";
import EditIcon from "@mui/icons-material/Edit";
import SearchIcon from "@mui/icons-material/Search";
import ClearIcon from "@mui/icons-material/Clear";
import ArrowUpwardIcon from "@mui/icons-material/ArrowUpward";
import ArrowDownwardIcon from "@mui/icons-material/ArrowDownward";
import Brightness4Icon from "@mui/icons-material/Brightness4";
import Brightness7Icon from "@mui/icons-material/Brightness7";

// Brand palette used to seed theme colors.
const MICROSOFT_BLUE = "#0078D4";
const MICROSOFT_DARK = "#0F6CBD";
const MICROSOFT_LIGHT = "#E5F1FB";

// API response and view model shapes map backend payloads into the UI.
type FolderItem = {
  name: string;
  updated: string | null;
};

type FileItem = {
  name: string;
  size: number | null;
  content_type?: string | null;
  updated: string | null;
};

type ContainersResponse = {
  path: string;
  type: "containers";
  containers: string[];
  folders: FolderItem[];
  files: FileItem[];
  updated: string;
};

type ItemsResponse = {
  path: string;
  type: "items";
  container: string;
  prefix: string;
  folders: FolderItem[];
  files: FileItem[];
  updated: string;
};

type ApiResponse = ContainersResponse | ItemsResponse;

// Human-readable byte formatting that scales by 1024 and picks a unit.
function formatBytes(bytes: number | null) {
  if (bytes === 0 || bytes == null) return "-";
  const units = ["B", "KB", "MB", "GB"];
  let size = bytes;
  let index = 0;
  while (size >= 1024 && index < units.length - 1) {
    size /= 1024;
    index += 1;
  }
  return `${size.toFixed(size >= 10 || index === 0 ? 0 : 1)} ${units[index]}`;
}

// Convert absolute blob names to display-relative names by trimming the prefix.
function relativeName(name: string, prefix: string) {
  if (!prefix) return name;
  if (name.startsWith(prefix)) return name.slice(prefix.length);
  return name;
}

// Resolve the parent prefix by dropping the final segment.
function parentPrefix(prefix: string) {
  const trimmed = prefix.replace(/\/$/, "");
  if (!trimmed) return "";
  const parts = trimmed.split("/");
  parts.pop();
  return parts.length ? `${parts.join("/")}/` : "";
}

// Locale-aware sorting with numeric awareness for consistent list ordering.
function compareStrings(a: string, b: string) {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
}

export default function App() {
  // Path state seeds from URL/localStorage so reloads resume navigation.
  const [path, setPath] = useState(() => {
    const params = new URLSearchParams(window.location.search);
    const fromUrl = params.get("path");
    if (fromUrl != null) return fromUrl;
    return localStorage.getItem("azurite-viewer:path") ?? "";
  });
  const [data, setData] = useState<ApiResponse | null>(null);
  const [uploading, setUploading] = useState(false);
  const [creatingContainer, setCreatingContainer] = useState(false);
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [moving, setMoving] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [newContainerName, setNewContainerName] = useState("");
  const [newFolderName, setNewFolderName] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showCreateContainer, setShowCreateContainer] = useState(false);
  const [showCreateFolder, setShowCreateFolder] = useState(false);
  const [showMoveDialog, setShowMoveDialog] = useState(false);
  const [showRenameDialog, setShowRenameDialog] = useState(false);
  const [showDeleteDialog, setShowDeleteDialog] = useState(false);
  const [moveDestination, setMoveDestination] = useState("");
  const [renameValue, setRenameValue] = useState("");
  const [selectedItems, setSelectedItems] = useState<string[]>([]);
  const [downloadStatus, setDownloadStatus] = useState<{
    state: "idle" | "preparing" | "ready" | "error";
    message: string;
  }>({ state: "idle", message: "" });
  const [searchQuery, setSearchQuery] = useState("");
  const [sortKey, setSortKey] = useState<"name" | "updated" | "size">("name");
  const [sortDir, setSortDir] = useState<"asc" | "desc">("asc");
  const [renderFolders, setRenderFolders] = useState(false);
  const [lastFolderPath, setLastFolderPath] = useState<string | null>(null);
  const [socketConnected, setSocketConnected] = useState(false);
  const prefersDarkMode = useMediaQuery("(prefers-color-scheme: dark)", { noSsr: true });
  const [useDarkMode, setUseDarkMode] = useState(prefersDarkMode);

  // Core fetch uses the current path to call /api/list and hydrate UI data.
  const fetchList = useCallback(async () => {
    setError(null);
    try {
      const recursiveParam = renderFolders ? "" : "&recursive=1";
      const response = await fetch(`/api/list?path=${encodeURIComponent(path)}${recursiveParam}`);
      if (!response.ok) {
        if (response.status === 404 && path) {
          setError(`404: Path not found (${path})`);
          setData(null);
          return;
        }
        throw new Error(await response.text());
      }
      const payload = (await response.json()) as ApiResponse;
      setData(payload);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Failed to load";
      setError(message);
    }
  }, [path, renderFolders]);
  const fetchListRef = useRef(fetchList);

  useEffect(() => {
    fetchListRef.current = fetchList;
  }, [fetchList]);

  useEffect(() => {
    fetchList();
  }, [fetchList]);

  // Subscribe to backend websocket events to refresh data in near real-time.
  useEffect(() => {
    let socket: WebSocket | null = null;
    let reconnectTimer: number | null = null;
    let refreshTimer: number | null = null;
    let reconnectDelayMs = 1000;
    let active = true;

    const connect = () => {
      if (!active) return;
      const protocol = window.location.protocol === "https:" ? "wss" : "ws";
      socket = new WebSocket(`${protocol}://${window.location.host}/api/ws`);

      socket.onopen = () => {
        if (!active) return;
        reconnectDelayMs = 1000;
        setSocketConnected(true);
      };

      socket.onmessage = (event) => {
        try {
          const payload = JSON.parse(event.data);
          if (payload?.type === "data_changed") {
            if (refreshTimer != null) {
              window.clearTimeout(refreshTimer);
            }
            refreshTimer = window.setTimeout(() => {
              fetchListRef.current();
              refreshTimer = null;
            }, 150);
          }
        } catch {
          // Ignore malformed payloads and keep socket connected.
        }
      };

      socket.onclose = () => {
        if (!active) return;
        setSocketConnected(false);
        reconnectTimer = window.setTimeout(connect, reconnectDelayMs);
        reconnectDelayMs = Math.min(reconnectDelayMs * 2, 10000);
      };

      socket.onerror = () => {
        socket?.close();
      };
    };

    connect();
    return () => {
      active = false;
      if (reconnectTimer != null) {
        window.clearTimeout(reconnectTimer);
      }
      if (refreshTimer != null) {
        window.clearTimeout(refreshTimer);
      }
      socket?.close();
    };
  }, []);

  // Sync path back into URL params and localStorage for deep-linking.
  useEffect(() => {
    const url = new URL(window.location.href);
    if (path) {
      url.searchParams.set("path", path);
      localStorage.setItem("azurite-viewer:path", path);
    } else {
      url.searchParams.delete("path");
      localStorage.removeItem("azurite-viewer:path");
    }
    window.history.replaceState({}, "", url);
  }, [path]);

  useEffect(() => {
    setSelectedItems([]);
  }, [path, data?.updated]);

  // When flattening folders, drop any folder selections that are no longer visible.
  useEffect(() => {
    if (!renderFolders) {
      setSelectedItems((prev) => prev.filter((name) => !name.endsWith("/")));
    }
  }, [renderFolders]);

  // Auto-dismiss "download ready" after a short timeout.
  useEffect(() => {
    if (downloadStatus.state !== "ready") return;
    const timer = window.setTimeout(() => {
      setDownloadStatus({ state: "idle", message: "" });
    }, 3000);
    return () => window.clearTimeout(timer);
  }, [downloadStatus]);

  // Resolve active container/prefix from the latest API response shape.
  const { container, prefix } = useMemo(() => {
    if (!data || data.type === "containers") {
      return { container: "", prefix: "" };
    }
    return { container: data.container, prefix: data.prefix };
  }, [data]);

  // Clear cached folder path when switching containers so it doesn't leak across.
  useEffect(() => {
    if (!lastFolderPath || !container) return;
    if (!lastFolderPath.startsWith(`${container}/`)) {
      setLastFolderPath(null);
    }
  }, [container, lastFolderPath]);

  // Derived UI state for filtering and sorting (computed from user inputs).
  const normalizedQuery = useMemo(() => searchQuery.trim().toLowerCase(), [searchQuery]);
  const sortMultiplier = sortDir === "asc" ? 1 : -1;
  const isItemsView = data?.type === "items";

  const selectedSet = useMemo(() => new Set(selectedItems), [selectedItems]);
  const selectedCount = selectedItems.length;
  const selectedHasFolder = useMemo(
    () => selectedItems.some((name) => name.endsWith("/")),
    [selectedItems]
  );

  // Filtered view of containers, folders, and files based on search/sort inputs.
  const filteredContainers = useMemo(() => {
    if (!data || data.type !== "containers") return [];
    const matches = normalizedQuery
      ? data.containers.filter((name) => name.toLowerCase().includes(normalizedQuery))
      : data.containers;
    return [...matches].sort((a, b) => compareStrings(a, b) * sortMultiplier);
  }, [data, normalizedQuery, sortMultiplier]);

  const filteredFolders = useMemo(() => {
    if (!data || data.type !== "items" || !renderFolders) return [];
    const matches = normalizedQuery
      ? data.folders.filter((folder) =>
          relativeName(folder.name, prefix).toLowerCase().includes(normalizedQuery)
        )
      : data.folders;
    return [...matches].sort((a, b) => {
      if (sortKey === "updated") {
        return compareStrings(a.updated ?? "", b.updated ?? "") * sortMultiplier;
      }
      const nameA = relativeName(a.name, prefix);
      const nameB = relativeName(b.name, prefix);
      return compareStrings(nameA, nameB) * sortMultiplier;
    });
  }, [data, normalizedQuery, prefix, sortKey, sortMultiplier]);

  const filteredFiles = useMemo(() => {
    if (!data || data.type !== "items") return [];
    const matches = normalizedQuery
      ? data.files.filter((file) => {
          const nameForSearch = renderFolders ? relativeName(file.name, prefix) : file.name;
          return nameForSearch.toLowerCase().includes(normalizedQuery);
        })
      : data.files;
    return [...matches].sort((a, b) => {
      if (sortKey === "size") {
        const sizeA = a.size ?? -1;
        const sizeB = b.size ?? -1;
        if (sizeA !== sizeB) {
          return (sizeA - sizeB) * sortMultiplier;
        }
      }
      if (sortKey === "updated") {
        return compareStrings(a.updated ?? "", b.updated ?? "") * sortMultiplier;
      }
      const nameA = renderFolders ? relativeName(a.name, prefix) : a.name;
      const nameB = renderFolders ? relativeName(b.name, prefix) : b.name;
      return compareStrings(nameA, nameB) * sortMultiplier;
    });
  }, [data, normalizedQuery, prefix, renderFolders, sortKey, sortMultiplier]);

  // Visible item list drives "select all" and empty state logic.
  const visibleItemNames = useMemo(() => {
    if (!renderFolders) {
      return filteredFiles.map((file) => file.name);
    }
    return [...filteredFolders.map((folder) => folder.name), ...filteredFiles.map((file) => file.name)];
  }, [filteredFolders, filteredFiles, renderFolders]);

  // Move targets include root, parent, and each folder under the current prefix.
  const moveOptions = useMemo(() => {
    if (!data || data.type !== "items") return [];
    const options = [{ label: "Container root", value: "" }];
    if (prefix) {
      const parent = parentPrefix(prefix);
      if (parent) {
        options.push({ label: "Parent folder (..)", value: parent });
      }
    }
    data.folders.forEach((folder) => {
      options.push({
        label: `/${relativeName(folder.name, prefix)}`,
        value: folder.name
      });
    });
    return options;
  }, [data, prefix]);

  // Breadcrumbs are built by expanding the path into incrementally longer segments.
  const breadcrumbItems = useMemo(() => {
    if (!path) return [{ label: "Containers", value: "" }];
    const parts = path.split("/").filter(Boolean);
    const items = [{ label: "Containers", value: "" }];
    if (parts.length > 0) {
      const containerName = parts[0];
      items.push({ label: containerName, value: containerName });
    }
    if (parts.length > 1) {
      let current = parts[0];
      for (let i = 1; i < parts.length; i += 1) {
        current = `${current}/${parts[i]}`;
        items.push({ label: parts[i], value: current });
      }
    }
    return items;
  }, [path]);

  // Navigation actions update the path to change the list scope.
  const onFolderClick = (folderName: string) => {
    if (!container) return;
    setPath(`${container}/${folderName}`);
  };

  const onParentClick = () => {
    if (!container) return;
    const parent = parentPrefix(prefix);
    if (!parent) {
      setPath(container);
      return;
    }
    setPath(`${container}/${parent}`);
  };

  // Upload and creation operations post to backend endpoints then refresh data.
  const onUpload = async (file: File) => {
    if (!file || !container) return;
    setUploading(true);
    const form = new FormData();
    form.append("file", file);
    try {
      const response = await fetch(`/api/upload?path=${encodeURIComponent(path)}`, {
        method: "POST",
        body: form
      });
      if (!response.ok) {
        throw new Error(await response.text());
      }
      await fetchList();
    } catch (err) {
      const message = err instanceof Error ? err.message : "Upload failed";
      setError(message);
    } finally {
      setUploading(false);
    }
  };

  const onCreateContainer = async () => {
    const name = newContainerName.trim();
    if (!name) {
      setError("Container name is required.");
      return;
    }
    setCreatingContainer(true);
    setError(null);
    try {
      const response = await fetch("/api/containers", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name })
      });
      if (!response.ok) {
        throw new Error(await response.text());
      }
      setNewContainerName("");
      setShowCreateContainer(false);
      await fetchList();
    } catch (err) {
      const message = err instanceof Error ? err.message : "Failed to create container";
      setError(message);
    } finally {
      setCreatingContainer(false);
    }
  };

  const onDeleteContainer = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    setError(null);
    try {
      const response = await fetch(
        `/api/containers?name=${encodeURIComponent(deleteTarget)}`,
        { method: "DELETE" }
      );
      if (!response.ok) {
        throw new Error(await response.text());
      }
      setDeleteTarget(null);
      await fetchList();
    } catch (err) {
      const message = err instanceof Error ? err.message : "Failed to delete container";
      setError(message);
    } finally {
      setDeleting(false);
    }
  };

  // Selection helper supports toggle and multi-select for list items.
  const updateSelection = (name: string, additive: boolean) => {
    setSelectedItems((prev) => {
      if (!additive) {
        return prev.includes(name) ? [] : [name];
      }
      if (prev.includes(name)) {
        return prev.filter((item) => item !== name);
      }
      return [...prev, name];
    });
  };

  const onCreateFolder = async () => {
    if (!container) return;
    const name = newFolderName.trim();
    if (!name) {
      setError("Folder name is required.");
      return;
    }
    setCreatingFolder(true);
    setError(null);
    try {
      const response = await fetch(`/api/folders?path=${encodeURIComponent(path)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name })
      });
      if (!response.ok) {
        throw new Error(await response.text());
      }
      setNewFolderName("");
      setShowCreateFolder(false);
      await fetchList();
    } catch (err) {
      const message = err instanceof Error ? err.message : "Failed to create folder";
      setError(message);
    } finally {
      setCreatingFolder(false);
    }
  };

  // Bulk item operations call backend endpoints and clear local selection.
  const onDeleteItems = async () => {
    if (!container || selectedItems.length === 0) return;
    setDeleting(true);
    setError(null);
    try {
      const response = await fetch("/api/items/delete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ container, items: selectedItems })
      });
      if (!response.ok) {
        throw new Error(await response.text());
      }
      setShowDeleteDialog(false);
      setSelectedItems([]);
      await fetchList();
    } catch (err) {
      const message = err instanceof Error ? err.message : "Failed to delete items";
      setError(message);
    } finally {
      setDeleting(false);
    }
  };

  const onMoveItems = async (destination: string, items = selectedItems) => {
    if (!container || items.length === 0) return;
    if (items.some((item) => item.endsWith("/") && destination.startsWith(item))) {
      setError("Cannot move a folder into itself.");
      return;
    }
    setMoving(true);
    setError(null);
    try {
      const response = await fetch("/api/items/move", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ container, items, destination })
      });
      if (!response.ok) {
        throw new Error(await response.text());
      }
      setShowMoveDialog(false);
      setSelectedItems([]);
      await fetchList();
    } catch (err) {
      const message = err instanceof Error ? err.message : "Failed to move items";
      setError(message);
    } finally {
      setMoving(false);
    }
  };

  const onRenameItem = async () => {
    if (!container || selectedItems.length !== 1) return;
    const newName = renameValue.trim();
    if (!newName) {
      setError("New name is required.");
      return;
    }
    setRenaming(true);
    setError(null);
    try {
      const response = await fetch("/api/items/rename", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ container, name: selectedItems[0], new_name: newName })
      });
      if (!response.ok) {
        throw new Error(await response.text());
      }
      setShowRenameDialog(false);
      setSelectedItems([]);
      await fetchList();
    } catch (err) {
      const message = err instanceof Error ? err.message : "Failed to rename item";
      setError(message);
    } finally {
      setRenaming(false);
    }
  };

  // Download helpers either redirect to a blob URL or request a zip payload.
  const downloadFile = (fileName: string) => {
    const target = `${container}/${fileName}`;
    window.location.href = `/api/download?path=${encodeURIComponent(target)}`;
  };

  const onDownloadSelected = async () => {
    if (!container || selectedItems.length === 0) return;
    if (selectedItems.length === 1 && !selectedItems[0].endsWith("/")) {
      downloadFile(selectedItems[0]);
      return;
    }
    setDownloadStatus({ state: "preparing", message: "Preparing zip..." });
    try {
      const response = await fetch("/api/download-zip", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ container, items: selectedItems, base_prefix: prefix })
      });
      if (!response.ok) {
        throw new Error(await response.text());
      }
      const blob = await response.blob();
      const url = window.URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = "azurite-download.zip";
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.URL.revokeObjectURL(url);
      setDownloadStatus({ state: "ready", message: "Download ready." });
    } catch (err) {
      const message = err instanceof Error ? err.message : "Download failed";
      setDownloadStatus({ state: "error", message });
    }
  };

  // Drag/drop support serializes selected items into the drag payload.
  const onDragStart = (event: React.DragEvent, name: string) => {
    const items = selectedSet.has(name) ? selectedItems : [name];
    if (!selectedSet.has(name)) {
      setSelectedItems([name]);
    }
    event.dataTransfer.setData("application/json", JSON.stringify(items));
    event.dataTransfer.effectAllowed = "move";
  };

  const onDropTo = async (event: React.DragEvent, destination: string) => {
    event.preventDefault();
    let items = selectedItems;
    const payload = event.dataTransfer.getData("application/json");
    if (payload) {
      try {
        const parsed = JSON.parse(payload);
        if (Array.isArray(parsed) && parsed.length) {
          items = parsed;
          setSelectedItems(parsed);
        }
      } catch {
        items = selectedItems;
      }
    }
    if (!items.length) return;
    await onMoveItems(destination, items);
  };

  // Click handlers update selection; double-click navigates or downloads.
  const onItemClick = (event: React.MouseEvent, name: string) => {
    updateSelection(name, event.ctrlKey || event.metaKey);
  };

  const onItemDoubleClick = (name: string) => {
    if (name.endsWith("/")) {
      onFolderClick(name);
      return;
    }
    if (container) {
      downloadFile(name);
    }
  };

  // Toggle between flat and folder views by rewriting the path state.
  const onToggleRenderFolders = () => {
    if (!renderFolders) {
      if (lastFolderPath && container && lastFolderPath.startsWith(`${container}/`)) {
        setPath(lastFolderPath);
      }
      setRenderFolders(true);
      return;
    }
    if (container && prefix) {
      setLastFolderPath(path);
      setPath(container);
    } else {
      setLastFolderPath(null);
    }
    setRenderFolders(false);
  };

  // Theme setup feeds MUI with palette, background, and typography tokens.
  const theme = useMemo(
    () =>
      createTheme({
        palette: {
          mode: useDarkMode ? "dark" : "light",
          primary: { main: MICROSOFT_BLUE, dark: MICROSOFT_DARK, light: "#5EB2FF" },
          background: {
            default: useDarkMode ? "#0b121a" : "#f5f9ff",
            paper: useDarkMode ? "#0f1b2b" : "#ffffff"
          }
        },
        typography: {
          fontFamily: "\"IBM Plex Sans\", \"Segoe UI Variable\", \"Segoe UI\", sans-serif"
        }
      }),
    [useDarkMode]
  );

  // Validation and empty-state helpers drive button states and placeholder text.
  const containerNameIsValid = useMemo(
    () => /^(?!.*--)[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])$/.test(newContainerName.trim()),
    [newContainerName]
  );

  const emptyItems = isItemsView && visibleItemNames.length === 0;
  const emptyContainers = data?.type === "containers" && filteredContainers.length === 0;
  const emptyMessage = normalizedQuery
    ? `No matches for "${searchQuery.trim()}".`
    : renderFolders
      ? "This folder is empty."
      : "No files in this folder.";

  return (
    <ThemeProvider theme={theme}>
      {/* Wrap content with ThemeProvider to supply palette/typography to MUI */}
      <Box
        sx={{
          minHeight: "100vh",
          background: (theme) =>
            theme.palette.mode === "dark"
              ? "radial-gradient(circle at top, #1c3550 0%, #0d1722 45%, #090f14 100%)"
              : `radial-gradient(circle at top, ${MICROSOFT_LIGHT} 0%, #f8fbff 45%, #ffffff 100%)`
        }}
      >
        <AppBar position="static" elevation={0} sx={{ background: MICROSOFT_BLUE }}>
          <Toolbar>
            <Typography variant="h6" sx={{ fontWeight: 600, letterSpacing: 0.5 }}>
              Azurite Viewer
            </Typography>
            <Box sx={{ flex: 1 }} />
            <Chip
              size="small"
              label={socketConnected ? "Server: Connected" : "Server: Disconnected"}
              sx={{
                mr: 1.5,
                color: "#fff",
                backgroundColor: socketConnected ? "rgba(16, 124, 16, 0.75)" : "rgba(198, 40, 40, 0.78)"
              }}
            />
            <IconButton
              color="inherit"
              onClick={() => setUseDarkMode((prev) => !prev)}
              aria-label={useDarkMode ? "Switch to light mode" : "Switch to dark mode"}
            >
              {useDarkMode ? <Brightness7Icon /> : <Brightness4Icon />}
            </IconButton>
          </Toolbar>
        </AppBar>

        <Container sx={{ py: 4 }} maxWidth="lg">
          {/* Controls bar groups actions, filters, and sorting into a single card */}
          <Box
            sx={{
              p: 2.5,
              borderRadius: 3,
              border: (theme) => `1px solid ${theme.palette.divider}`,
              background: (theme) => theme.palette.background.paper,
              boxShadow: (theme) =>
                theme.palette.mode === "dark"
                  ? "0 18px 40px rgba(0, 0, 0, 0.5)"
                  : "0 18px 40px rgba(15, 108, 189, 0.12)"
            }}
          >
            <Stack
              direction={{ xs: "column", md: "row" }}
              spacing={2}
              alignItems={{ xs: "stretch", md: "center" }}
            >
              <Box sx={{ flex: 1 }} />
              <Stack direction="row" spacing={1} alignItems="center" sx={{ flexWrap: "wrap", rowGap: 1 }}>
                {selectedCount ? (
                  <Chip
                    label={`${selectedCount} selected`}
                    size="small"
                    sx={{
                      background: (theme) =>
                        theme.palette.mode === "dark" ? "rgba(0, 120, 212, 0.2)" : MICROSOFT_LIGHT,
                      color: (theme) =>
                        theme.palette.mode === "dark" ? theme.palette.primary.light : MICROSOFT_DARK
                    }}
                  />
                ) : null}
                <Button
                  variant="outlined"
                  startIcon={<CreateNewFolderIcon />}
                  disabled={!container}
                  onClick={() => setShowCreateFolder(true)}
                >
                  New folder
                </Button>
                <Button
                  variant="outlined"
                  startIcon={<DownloadIcon />}
                  disabled={!selectedCount}
                  onClick={onDownloadSelected}
                >
                  {selectedCount > 1 || selectedHasFolder ? "Download zip" : "Download"}
                </Button>
                <Button
                  variant="outlined"
                  startIcon={<DriveFileMoveIcon />}
                  disabled={!selectedCount}
                  onClick={() => {
                    setMoveDestination(parentPrefix(prefix));
                    setShowMoveDialog(true);
                  }}
                >
                  Move
                </Button>
                <Button
                  variant="outlined"
                  startIcon={<EditIcon />}
                  disabled={selectedCount !== 1}
                  onClick={() => {
                    const current = selectedItems[0];
                    setRenameValue(relativeName(current, prefix).replace(/\/$/, ""));
                    setShowRenameDialog(true);
                  }}
                >
                  Rename
                </Button>
                <Button
                  variant="outlined"
                  color="error"
                  startIcon={<DeleteIcon />}
                  disabled={!selectedCount}
                  onClick={() => setShowDeleteDialog(true)}
                >
                  Delete
                </Button>
                <Button
                  variant="contained"
                  component="label"
                  startIcon={<CloudUploadIcon />}
                  disabled={uploading || !container}
                >
                  {uploading ? "Uploading" : "Upload"}
                  <input
                    type="file"
                    hidden
                    onChange={(event) => {
                      const file = event.target.files?.[0];
                      if (file) {
                        onUpload(file);
                      }
                      event.currentTarget.value = "";
                    }}
                  />
                </Button>
                <IconButton onClick={() => fetchList()} aria-label="Refresh">
                  <RefreshIcon />
                </IconButton>
              </Stack>
            </Stack>
            <Divider sx={{ my: 2 }} />
            <Stack spacing={2} alignItems="stretch">
              <Stack
                direction={{ xs: "column", md: "row" }}
                spacing={2}
                alignItems={{ xs: "stretch", md: "center" }}
              >
                <TextField
                  size="small"
                  fullWidth
                  value={searchQuery}
                  onChange={(event) => setSearchQuery(event.target.value)}
                  placeholder={
                    isItemsView ? (renderFolders ? "Search folders and files" : "Search files") : "Search containers"
                  }
                  InputProps={{
                    startAdornment: (
                      <InputAdornment position="start">
                        <SearchIcon fontSize="small" />
                      </InputAdornment>
                    ),
                    endAdornment: searchQuery ? (
                      <InputAdornment position="end">
                        <IconButton
                          size="small"
                          aria-label="Clear search"
                          onClick={() => setSearchQuery("")}
                        >
                          <ClearIcon fontSize="small" />
                        </IconButton>
                      </InputAdornment>
                    ) : null
                  }}
                />
                {isItemsView ? (
                  <Stack direction="row" spacing={1} alignItems="center" sx={{ flexWrap: "nowrap" }}>
                    <TextField
                      select
                      size="small"
                      label="Sort by"
                      value={sortKey}
                      onChange={(event) => setSortKey(event.target.value as "name" | "updated" | "size")}
                      sx={{ minWidth: 140, flexShrink: 1 }}
                    >
                      <MenuItem value="name">Name</MenuItem>
                      <MenuItem value="updated">Last updated</MenuItem>
                      <MenuItem value="size">Size</MenuItem>
                    </TextField>
                    <IconButton
                      aria-label="Toggle sort direction"
                      onClick={() => setSortDir((prev) => (prev === "asc" ? "desc" : "asc"))}
                    >
                      {sortDir === "asc" ? <ArrowUpwardIcon /> : <ArrowDownwardIcon />}
                    </IconButton>
                  </Stack>
                ) : null}
              </Stack>
              {isItemsView ? (
                <Stack direction="row" spacing={1} alignItems="center" sx={{ flexWrap: "wrap" }}>
                  <Button size="small" variant="text" onClick={onToggleRenderFolders}>
                    {renderFolders ? "Flatten folders" : "Expand folders"}
                  </Button>
                  <Button
                    size="small"
                    variant="text"
                    disabled={visibleItemNames.length === 0}
                    onClick={() => setSelectedItems(visibleItemNames)}
                  >
                    Select all
                  </Button>
                  {selectedCount ? (
                    <Button size="small" variant="text" onClick={() => setSelectedItems([])}>
                      Clear selection
                    </Button>
                  ) : null}
                </Stack>
              ) : null}
            </Stack>
          </Box>

          <Box sx={{ mt: 3 }}>
            {/* Error and download status banners render as cards above content */}
            {error ? (
              <Card sx={{ mb: 2, borderLeft: `4px solid ${MICROSOFT_DARK}` }}>
                <CardContent>
                  <Typography color="error">{error}</Typography>
                </CardContent>
              </Card>
            ) : null}

            {downloadStatus.state !== "idle" ? (
              <Card sx={{ mb: 2, borderLeft: `4px solid ${MICROSOFT_BLUE}` }}>
                <CardContent sx={{ display: "flex", alignItems: "center", gap: 2 }}>
                  {downloadStatus.state === "preparing" ? <CircularProgress size={18} /> : null}
                  <Typography
                    color={downloadStatus.state === "error" ? "error" : "text.primary"}
                    sx={{ fontWeight: 500 }}
                  >
                    {downloadStatus.message}
                  </Typography>
                </CardContent>
              </Card>
            ) : null}

            {/* Containers overview renders container cards and create form */}
            {data?.type === "containers" ? (
              <Stack spacing={2}>
                <Stack direction="row" alignItems="center" spacing={1}>
                  <Typography
                    variant="h5"
                    sx={{ fontWeight: 600, color: (theme) => theme.palette.text.primary }}
                  >
                    Containers
                  </Typography>
                  <Typography variant="body2" color="text.secondary">
                    {filteredContainers.length} total
                  </Typography>
                  <IconButton
                    aria-label="Add container"
                    onClick={() => setShowCreateContainer((prev) => !prev)}
                    color="primary"
                    size="small"
                  >
                    <AddIcon />
                  </IconButton>
                </Stack>
                <Collapse in={showCreateContainer} timeout="auto" unmountOnExit>
                  <Card sx={{ p: 2, border: (theme) => `1px solid ${theme.palette.divider}` }}>
                    <Stack direction={{ xs: "column", md: "row" }} spacing={2} alignItems="center">
                      <TextField
                        label="New container name"
                        size="small"
                        fullWidth
                        value={newContainerName}
                        onChange={(event) => setNewContainerName(event.target.value)}
                        helperText="Lowercase letters, numbers, and hyphens (3-63 chars, no consecutive '--')."
                        error={Boolean(newContainerName) && !containerNameIsValid}
                      />
                      <Button
                        variant="contained"
                        onClick={onCreateContainer}
                        disabled={creatingContainer || !containerNameIsValid}
                      >
                        {creatingContainer ? "Creating..." : "Create container"}
                      </Button>
                    </Stack>
                  </Card>
                </Collapse>
                <Stack direction={{ xs: "column", md: "row" }} spacing={2} flexWrap="wrap">
                  {emptyContainers ? (
                    <Typography color="text.secondary">
                      {normalizedQuery ? "No containers match this search." : "No containers found."}
                    </Typography>
                  ) : null}
                  {filteredContainers.map((name) => (
                    <Card key={name} sx={{ width: { xs: "100%", md: 240 } }}>
                      <CardActionArea onClick={() => setPath(name)}>
                        <CardContent>
                          <Typography variant="subtitle1" sx={{ fontWeight: 600 }}>
                            {name}
                          </Typography>
                        </CardContent>
                      </CardActionArea>
                      <Divider />
                      <Box sx={{ display: "flex", justifyContent: "flex-end", px: 1, py: 0.5 }}>
                        <Button
                          size="small"
                          color="error"
                          startIcon={<DeleteIcon />}
                          onClick={(event) => {
                            event.stopPropagation();
                            setDeleteTarget(name);
                          }}
                        >
                          Delete
                        </Button>
                      </Box>
                    </Card>
                  ))}
                </Stack>
              </Stack>
            ) : null}

            {/* Items view renders breadcrumbs plus folder/file cards */}
            {data?.type === "items" ? (
              <Stack spacing={2}>
                <Stack
                  direction={{ xs: "column", md: "row" }}
                  spacing={1}
                  alignItems={{ xs: "flex-start", md: "center" }}
                >
                  <Breadcrumbs sx={{ flex: 1 }}>
                    {breadcrumbItems.map((item) => (
                      <Button
                        key={item.value}
                        onClick={() => setPath(item.value)}
                        size="small"
                        sx={{
                          textTransform: "none",
                          fontWeight: 600,
                          color: (theme) => theme.palette.primary.main
                        }}
                      >
                        {item.label}
                      </Button>
                    ))}
                  </Breadcrumbs>
                  <Typography variant="body2" sx={{ color: (theme) => theme.palette.text.secondary }}>
                    {renderFolders
                      ? `${filteredFolders.length} folders, ${filteredFiles.length} files`
                      : `${filteredFiles.length} files`}
                  </Typography>
                </Stack>
                <Divider />
                <Stack spacing={1}>
                  {emptyItems ? <Typography color="text.secondary">{emptyMessage}</Typography> : null}
                  {renderFolders && prefix ? (
                    <Card
                      variant="outlined"
                      sx={{ borderStyle: "dashed" }}
                      onDragOver={(event) => {
                        if (selectedCount) {
                          event.preventDefault();
                        }
                      }}
                      onDrop={(event) => onDropTo(event, parentPrefix(prefix))}
                    >
                      <CardActionArea onClick={onParentClick}>
                        <CardContent sx={{ display: "flex", alignItems: "center" }}>
                          <FolderOpenIcon sx={{ color: (theme) => theme.palette.primary.main, mr: 2 }} />
                          <Box sx={{ flex: 1 }}>
                            <Typography sx={{ fontWeight: 600 }}>..</Typography>
                            <Typography variant="body2" color="text.secondary">
                              Parent folder
                            </Typography>
                          </Box>
                        </CardContent>
                      </CardActionArea>
                    </Card>
                  ) : null}
                  {renderFolders
                    ? filteredFolders.map((folder) => {
                        const isSelected = selectedSet.has(folder.name);
                        return (
                          <Card
                            key={folder.name}
                            variant="outlined"
                            draggable
                            onDragStart={(event) => onDragStart(event, folder.name)}
                            onDragOver={(event) => {
                              if (selectedCount) {
                                event.preventDefault();
                              }
                            }}
                            onDrop={(event) => onDropTo(event, folder.name)}
                            sx={{
                              borderColor: isSelected ? MICROSOFT_BLUE : undefined,
                              boxShadow: (theme) =>
                                isSelected ? `0 0 0 2px ${theme.palette.primary.main}` : undefined
                            }}
                          >
                            <CardActionArea
                              onClick={(event) => onItemClick(event, folder.name)}
                              onDoubleClick={() => onItemDoubleClick(folder.name)}
                            >
                              <CardContent sx={{ display: "flex", alignItems: "center" }}>
                                <Checkbox
                                  checked={isSelected}
                                  onClick={(event) => {
                                    event.stopPropagation();
                                    updateSelection(folder.name, event.ctrlKey || event.metaKey);
                                  }}
                                />
                                <FolderIcon sx={{ color: MICROSOFT_BLUE, mr: 2 }} />
                                <Box sx={{ flex: 1 }}>
                                  <Typography sx={{ fontWeight: 600 }}>
                                    {relativeName(folder.name, prefix)}
                                  </Typography>
                                  <Typography variant="body2" color="text.secondary">
                                    Folder
                                  </Typography>
                                </Box>
                                <IconButton
                                  aria-label="Open folder"
                                  onClick={(event) => {
                                    event.stopPropagation();
                                    onFolderClick(folder.name);
                                  }}
                                >
                                  <FolderOpenIcon />
                                </IconButton>
                              </CardContent>
                            </CardActionArea>
                          </Card>
                        );
                      })
                    : null}
                  {filteredFiles.map((file) => {
                    const isSelected = selectedSet.has(file.name);
                    return (
                      <Card
                        key={file.name}
                        variant="outlined"
                        draggable
                        onDragStart={(event) => onDragStart(event, file.name)}
                        sx={{
                          borderColor: isSelected ? MICROSOFT_BLUE : undefined,
                          boxShadow: (theme) =>
                            isSelected ? `0 0 0 2px ${theme.palette.primary.main}` : undefined
                        }}
                      >
                        <CardActionArea
                          onClick={(event) => onItemClick(event, file.name)}
                          onDoubleClick={() => onItemDoubleClick(file.name)}
                        >
                          <CardContent sx={{ display: "flex", alignItems: "center" }}>
                            <Checkbox
                              checked={isSelected}
                              onClick={(event) => {
                                event.stopPropagation();
                                updateSelection(file.name, event.ctrlKey || event.metaKey);
                              }}
                            />
                            <Box sx={{ flex: 1 }}>
                              <Typography sx={{ fontWeight: 600 }}>
                                {renderFolders ? relativeName(file.name, prefix) : file.name}
                              </Typography>
                              <Typography variant="body2" color="text.secondary">
                                {formatBytes(file.size)}
                              </Typography>
                            </Box>
                          </CardContent>
                        </CardActionArea>
                      </Card>
                    );
                  })}
                </Stack>
              </Stack>
            ) : null}
          </Box>
          <Typography
            component="a"
            href="https://github.com/0x32-l3git/Azurite-Viewer/"
            target="_blank"
            rel="noopener noreferrer"
            variant="body2"
            sx={{
              mt: 4,
              display: "block",
              textAlign: "center",
              color: (theme) => theme.palette.text.secondary,
              textDecoration: "none",
              "&:hover": { textDecoration: "underline" }
            }}
          >
            Azurite-Viewer 1.0.0 by 0x32
          </Typography>
        </Container>
      </Box>

      {/* Confirmation and edit dialogs use MUI Dialog primitives */}
      <Dialog open={Boolean(deleteTarget)} onClose={() => setDeleteTarget(null)}>
        <DialogTitle>Delete container</DialogTitle>
        <DialogContent>
          <Typography>
            {`Delete "${deleteTarget}" and all blobs inside? This cannot be undone.`}
          </Typography>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setDeleteTarget(null)} disabled={deleting}>
            Cancel
          </Button>
          <Button color="error" onClick={onDeleteContainer} disabled={deleting}>
            {deleting ? "Deleting..." : "Delete"}
          </Button>
        </DialogActions>
      </Dialog>

      <Dialog open={showCreateFolder} onClose={() => setShowCreateFolder(false)} fullWidth>
        <DialogTitle>New folder</DialogTitle>
        <DialogContent>
          <TextField
            autoFocus
            margin="dense"
            label="Folder name"
            fullWidth
            value={newFolderName}
            onChange={(event) => setNewFolderName(event.target.value)}
            helperText="Folders appear once they contain items."
          />
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setShowCreateFolder(false)} disabled={creatingFolder}>
            Cancel
          </Button>
          <Button onClick={onCreateFolder} disabled={creatingFolder || !newFolderName.trim()}>
            {creatingFolder ? "Creating..." : "Create folder"}
          </Button>
        </DialogActions>
      </Dialog>

      <Dialog open={showMoveDialog} onClose={() => setShowMoveDialog(false)} fullWidth>
        <DialogTitle>Move selected items</DialogTitle>
        <DialogContent>
          <Stack spacing={2} sx={{ mt: 1 }}>
            <TextField
              select
              label="Destination"
              value={moveDestination}
              onChange={(event) => setMoveDestination(event.target.value)}
              helperText="Pick a destination or drag items directly into a folder."
            >
              {moveOptions.map((option) => (
                <MenuItem key={option.value || "root"} value={option.value}>
                  {option.label}
                </MenuItem>
              ))}
            </TextField>
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setShowMoveDialog(false)} disabled={moving}>
            Cancel
          </Button>
          <Button onClick={() => onMoveItems(moveDestination)} disabled={moving}>
            {moving ? "Moving..." : "Move"}
          </Button>
        </DialogActions>
      </Dialog>

      <Dialog open={showRenameDialog} onClose={() => setShowRenameDialog(false)} fullWidth>
        <DialogTitle>Rename</DialogTitle>
        <DialogContent>
          <TextField
            autoFocus
            margin="dense"
            label="New name"
            fullWidth
            value={renameValue}
            onChange={(event) => setRenameValue(event.target.value)}
            helperText="Use a single name (no slashes)."
          />
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setShowRenameDialog(false)} disabled={renaming}>
            Cancel
          </Button>
          <Button onClick={onRenameItem} disabled={renaming || !renameValue.trim()}>
            {renaming ? "Renaming..." : "Rename"}
          </Button>
        </DialogActions>
      </Dialog>

      <Dialog open={showDeleteDialog} onClose={() => setShowDeleteDialog(false)} fullWidth>
        <DialogTitle>Delete selected items</DialogTitle>
        <DialogContent>
          <Typography>
            {`Delete ${selectedCount} item${selectedCount === 1 ? "" : "s"}? This cannot be undone.`}
          </Typography>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setShowDeleteDialog(false)} disabled={deleting}>
            Cancel
          </Button>
          <Button color="error" onClick={onDeleteItems} disabled={deleting}>
            {deleting ? "Deleting..." : "Delete"}
          </Button>
        </DialogActions>
      </Dialog>
    </ThemeProvider>
  );
}
