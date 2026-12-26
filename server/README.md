# ChartDB Companion Server

A zero-dependency, plug-and-play backend server for [ChartDB](https://github.com/chartdb/chartdb) using Node.js built-in HTTP and SQLite (`node:sqlite`).

Anyone can run it alongside ChartDB to persist diagrams, tables, relationships, dependencies, areas, custom types, notes, filters, and default config in a single SQLite file instead of browser IndexedDB.

## Quick Start

### Option 1: Docker Compose (ChartDB + Server together)

From the repository root:

```bash
docker compose up --build
```

- ChartDB UI: `http://localhost:8080`
- Companion API: `http://localhost:3001/api/v1/health`

### Option 2: Run the Server Directly (Node.js >= 22.5)

```bash
node server/server.mjs
```

No `npm install` required. The SQLite database is automatically created at `./data/chartdb.sqlite`.

Then start ChartDB pointed at it:

```bash
# In .env or shell environment
VITE_STORAGE_API_URL=http://localhost:3001
npm run dev
```

Or with Docker:

```bash
docker run -d \
  -p 3001:3001 \
  -v chartdb-data:/data \
  -e DB_PATH=/data/chartdb.sqlite \
  ./server

docker run -d \
  -p 8080:80 \
  -e STORAGE_API_URL=http://localhost:3001 \
  ghcr.io/chartdb/chartdb:latest
```

> **Note:** When `STORAGE_API_URL` is unset, ChartDB falls back seamlessly to local IndexedDB storage.

## Environment Variables

### Server

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `3001` | Port to listen on |
| `HOST` | `0.0.0.0` | Bind address |
| `DB_PATH` | `./data/chartdb.sqlite` | Path to the SQLite database file (or `:memory:`) |
| `API_KEY` | *(empty)* | Optional bearer token required on all `/api/v1/*` routes except `/health` |
| `CORS_ORIGIN` | `*` | Allowed `Access-Control-Allow-Origin` header value |
| `MAX_BODY_BYTES` | `10485760` | Maximum JSON request body size in bytes (10 MB) |

### ChartDB Client

| Variable | Description |
| --- | --- |
| `STORAGE_API_URL` (Docker) / `VITE_STORAGE_API_URL` (Vite) | Base URL of the companion server (e.g., `http://localhost:3001`). Leave blank to use IndexedDB. |
| `STORAGE_API_KEY` (Docker) / `VITE_STORAGE_API_KEY` (Vite) | Optional bearer token sent in `Authorization: Bearer <key>`. |

> **Security note:** For public deployments, prefer placing both ChartDB and the server behind a reverse proxy (e.g., Nginx/Caddy) that handles auth and TLS instead of exposing `STORAGE_API_KEY` to browsers via `window.env`.

## API Reference

For full endpoint documentation, request/response payloads, `curl` examples, and error codes, see **[API.md](./API.md)** (and the OpenAPI 3.1 spec in **[openapi.yaml](./openapi.yaml)**).

Quick overview (`/api/v1`):

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/v1/health` | Health check (always public) |
| `GET` | `/api/v1/config` | Get singleton ChartDB config |
| `PATCH` | `/api/v1/config` | Update config fields |
| `GET` | `/api/v1/diagrams` | List diagrams (supports `includeTables`, `includeRelationships`, `includeDependencies`, `includeAreas`, `includeCustomTypes`, `includeNotes`) |
| `POST` | `/api/v1/diagrams` | Create a diagram and optional nested entities atomically |
| `GET` | `/api/v1/diagrams/:id` | Get a diagram (supports same `include*` flags) |
| `PATCH` | `/api/v1/diagrams/:id` | Update diagram metadata (handles ID changes with cascade) |
| `DELETE` | `/api/v1/diagrams/:id` | Delete a diagram and all child records |
| `GET` / `PUT` / `DELETE` | `/api/v1/diagrams/:id/filter` | Manage per-diagram filter |
| `GET` / `POST` / `DELETE` | `/api/v1/diagrams/:diagramId/:collection` | List, add, or clear items |
| `GET` / `PUT` / `DELETE` | `/api/v1/diagrams/:diagramId/:collection/:id` | Get, upsert, or delete an item |
| `PATCH` | `/api/v1/:collection/:id` | Partially update an item by ID |

Supported `:collection` values: `tables`, `relationships`, `dependencies`, `areas`, `custom-types`, `notes`.

## Running Tests

```bash
node --test server/server.test.mjs
```
