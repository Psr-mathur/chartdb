# ChartDB Companion Server API Documentation

Base URL (default): `http://localhost:3001/api/v1`

An importable OpenAPI 3.1 specification is also available in [`openapi.yaml`](./openapi.yaml).

---

## General Conventions

- **Content-Type:** JSON (`application/json; charset=utf-8`) for all requests and responses with a body.
- **Request Body Limit:** `10 MB` by default (configurable via `MAX_BODY_BYTES`).
- **Authentication:** Optional. When `API_KEY` is configured on the server, every `/api/v1/*` endpoint **except** `/api/v1/health` (and `/health`) requires:
  ```http
  Authorization: Bearer <API_KEY>
  ```
- **CORS:** Enabled with `Access-Control-Allow-Origin` set to `CORS_ORIGIN` (defaults to `*`). `OPTIONS` preflight requests return `204 No Content`.
- **Timestamps:**
  - `Diagram.createdAt` / `Diagram.updatedAt` and `Config.exportActions[]` are ISO-8601 strings over JSON (ChartDB's `RemoteStorageProvider` revives them back into `Date` instances).
  - Child entities (`tables`, `relationships`, `dependencies`) use numeric Unix millisecond timestamps (`createdAt: number`).
- **URL Encoding:** Path IDs (`:id`, `:diagramId`) are decoded with `decodeURIComponent`, so encode special characters when calling the API directly.

### Error Responses

All error responses return JSON with a single `error` message:

```json
{
    "error": "Diagram not found"
}
```

| Status | Meaning |
| --- | --- |
| `400` | Invalid JSON body, missing/invalid `id`, malformed URL path, or non-object payload |
| `401` | Missing or invalid `Authorization: Bearer <API_KEY>` header (when `API_KEY` is set) |
| `404` | Diagram, child item, filter, or route not found |
| `405` | HTTP method not supported on that route |
| `409` | Conflict — resource with the same `id` already exists |
| `413` | Request body exceeded `MAX_BODY_BYTES` |
| `500` | Unexpected server error |

---

## Health Check

### `GET /api/v1/health`

Also available at `GET /health`. Always public (bypasses `API_KEY` auth).

**Response `200 OK`**

```json
{
    "status": "ok",
    "storage": "sqlite",
    "diagrams": 2
}
```

```bash
curl http://localhost:3001/api/v1/health
```

---

## Config

Singleton workspace configuration stored at row `id = 1`. Automatically initialized on server startup.

### `GET /api/v1/config`

**Response `200 OK`**

```json
{
    "id": 1,
    "defaultDiagramId": "diag_main",
    "exportActions": ["2026-12-26T06:00:00.000Z"]
}
```

### `PATCH /api/v1/config`

Partially updates the singleton config (`id` is always forced to `1`).

**Request Body**

```json
{
    "defaultDiagramId": "diag_main",
    "exportActions": ["2026-12-26T06:00:00.000Z"]
}
```

**Response `200 OK`** — returns the merged config object.

```bash
curl -X PATCH http://localhost:3001/api/v1/config \
  -H "Content-Type: application/json" \
  -d '{"defaultDiagramId":"diag_main"}'
```

---

## Diagrams

Valid `databaseType` values:
`generic`, `postgresql`, `mysql`, `sql_server`, `mariadb`, `sqlite`, `clickhouse`, `cockroachdb`, `oracle`.

### Query Parameters for Hydration (`GET /diagrams` & `GET /diagrams/:id`)

By default, only diagram metadata is returned. Pass any combination of these query parameters with value `true` to embed child collections in a single response (avoiding N+1 requests):

| Query Parameter | Embedded Property | Notes |
| --- | --- | --- |
| `includeTables=true` | `tables` | `DBTable[]` |
| `includeRelationships=true` | `relationships` | `DBRelationship[]` (sorted alphabetically by `name`) |
| `includeDependencies=true` | `dependencies` | `DBDependency[]` |
| `includeAreas=true` | `areas` | `Area[]` |
| `includeCustomTypes=true` | `customTypes` | `DBCustomType[]` (sorted alphabetically by `name`) |
| `includeNotes=true` | `notes` | `Note[]` |

---

### `GET /api/v1/diagrams` (List Diagrams)

**Response `200 OK`** — array of diagrams (with any requested `include*` collections).

```bash
curl "http://localhost:3001/api/v1/diagrams?includeTables=true&includeRelationships=true"
```

---

### `POST /api/v1/diagrams` (Create Diagram)

Creates a diagram and any optional nested child arrays (`tables`, `relationships`, `dependencies`, `areas`, `customTypes`, `notes`) inside a **single SQLite transaction**. If any child item fails validation or conflicts on `id`, the entire transaction rolls back.

**Request Body**

```json
{
    "id": "diag_main",
    "name": "E-Commerce Schema",
    "databaseType": "postgresql",
    "createdAt": "2026-12-26T06:00:00.000Z",
    "updatedAt": "2026-12-26T06:00:00.000Z",
    "tables": [
        {
            "id": "tbl_users",
            "name": "users",
            "schema": "public",
            "x": 100,
            "y": 120,
            "fields": [],
            "indexes": [],
            "color": "#6366f1",
            "isView": false,
            "createdAt": 1766728800000
        }
    ],
    "relationships": [],
    "dependencies": [],
    "areas": [],
    "customTypes": [],
    "notes": []
}
```

**Response `201 Created`** — returns the saved diagram metadata (without nested arrays).

```bash
curl -X POST http://localhost:3001/api/v1/diagrams \
  -H "Content-Type: application/json" \
  -d '{
    "id": "diag_main",
    "name": "E-Commerce Schema",
    "databaseType": "postgresql",
    "createdAt": "2026-12-26T06:00:00.000Z",
    "updatedAt": "2026-12-26T06:00:00.000Z"
  }'
```

**Errors:** `400` (missing/invalid `id` or invalid child item), `409` (duplicate diagram or child `id`).

---

### `GET /api/v1/diagrams/:diagramId` (Get Diagram)

**Response `200 OK`** — returns the diagram object (with any requested `include*` collections).

```bash
curl "http://localhost:3001/api/v1/diagrams/diag_main?includeTables=true&includeRelationships=true&includeDependencies=true&includeAreas=true&includeCustomTypes=true&includeNotes=true"
```

**Errors:** `404` if the diagram does not exist.

---

### `PATCH /api/v1/diagrams/:diagramId` (Update / Rename / Re-ID Diagram)

Partially updates diagram metadata. Nested collection arrays in the patch body are ignored (manage child items through their collection endpoints).

If `id` is changed in the payload, all foreign keys (`ON UPDATE CASCADE`) and embedded `diagramId` values inside every child JSON record and the diagram filter are updated atomically in the same transaction.

**Request Body**

```json
{
    "name": "E-Commerce Schema v2",
    "updatedAt": "2026-12-26T06:30:00.000Z"
}
```

**Response `200 OK`** — returns the updated diagram metadata.

```bash
curl -X PATCH http://localhost:3001/api/v1/diagrams/diag_main \
  -H "Content-Type: application/json" \
  -d '{"name":"E-Commerce Schema v2","updatedAt":"2026-12-26T06:30:00.000Z"}'
```

**Errors:** `400` (non-object body), `404` (diagram not found), `409` (target `id` already exists).

---

### `DELETE /api/v1/diagrams/:diagramId` (Delete Diagram)

Deletes the diagram and cascades to all child records (`tables`, `relationships`, `dependencies`, `areas`, `custom-types`, `notes`, and `filter`).

**Response `204 No Content`**

```bash
curl -X DELETE http://localhost:3001/api/v1/diagrams/diag_main
```

> Note: Deleting a non-existent ID is idempotent and also returns `204 No Content`.

---

## Diagram Filter

Stores visibility filters per diagram (union logic over `schemaIds` and `tableIds`).

### `GET /api/v1/diagrams/:diagramId/filter`

**Response `200 OK`**

```json
{
    "diagramId": "diag_main",
    "schemaIds": ["public"],
    "tableIds": ["tbl_users"]
}
```

**Errors:** `404` if no filter is saved for the diagram.

### `PUT /api/v1/diagrams/:diagramId/filter`

Creates or replaces the filter for the diagram.

```bash
curl -X PUT http://localhost:3001/api/v1/diagrams/diag_main/filter \
  -H "Content-Type: application/json" \
  -d '{"schemaIds":["public"],"tableIds":["tbl_users"]}'
```

**Response `200 OK`** — returns the saved filter with `diagramId`.
**Errors:** `400` (non-object body), `404` (diagram does not exist).

### `DELETE /api/v1/diagrams/:diagramId/filter`

**Response `204 No Content`**

```bash
curl -X DELETE http://localhost:3001/api/v1/diagrams/diag_main/filter
```

---

## Child Collections

All six child entity types share the same REST pattern:

| `:collection` | SQLite Table | Notes |
| --- | --- | --- |
| `tables` | `db_tables` | `DBTable` |
| `relationships` | `db_relationships` | `DBRelationship` (list sorted by `name`) |
| `dependencies` | `db_dependencies` | `DBDependency` |
| `areas` | `areas` | `Area` |
| `custom-types` | `db_custom_types` | `DBCustomType` (list sorted by `name`) |
| `notes` | `notes` | `Note` |

### Endpoints

| Method | Path | Purpose | Status |
| --- | --- | --- | --- |
| `GET` | `/api/v1/diagrams/:diagramId/:collection` | List all items for a diagram | `200` |
| `POST` | `/api/v1/diagrams/:diagramId/:collection` | Create a new item (fails with `409` on duplicate `id`) | `201` |
| `DELETE` | `/api/v1/diagrams/:diagramId/:collection` | Delete all items of this type for a diagram | `204` |
| `GET` | `/api/v1/diagrams/:diagramId/:collection/:id` | Get a single item scoped to the diagram | `200` / `404` |
| `PUT` | `/api/v1/diagrams/:diagramId/:collection/:id` | Upsert (create or replace) an item with path `id` | `200` |
| `DELETE` | `/api/v1/diagrams/:diagramId/:collection/:id` | Delete a single item scoped to the diagram | `204` |
| `PATCH` | `/api/v1/:collection/:id` | Partially update an item by global `id` | `200` / `404` |

> Why is `PATCH` at `/api/v1/:collection/:id` (without `:diagramId`)?
> Because ChartDB's `StorageContext.update*({ id, attributes })` methods only pass the item `id` and partial `attributes`.

### Payload Examples

#### Table (`tables`)

```bash
# Create table
curl -X POST http://localhost:3001/api/v1/diagrams/diag_main/tables \
  -H "Content-Type: application/json" \
  -d '{
    "id": "tbl_orders",
    "name": "orders",
    "schema": "public",
    "x": 420,
    "y": 120,
    "fields": [],
    "indexes": [],
    "color": "#10b981",
    "isView": false,
    "createdAt": 1766728800000
  }'

# Partial update (e.g., move or rename table)
curl -X PATCH http://localhost:3001/api/v1/tables/tbl_orders \
  -H "Content-Type: application/json" \
  -d '{"x": 500, "y": 180}'

# Upsert (create or replace)
curl -X PUT http://localhost:3001/api/v1/diagrams/diag_main/tables/tbl_orders \
  -H "Content-Type: application/json" \
  -d '{"id":"tbl_orders","name":"orders","x":500,"y":180,"fields":[],"indexes":[],"color":"#10b981","isView":false,"createdAt":1766728800000}'

# Delete table
curl -X DELETE http://localhost:3001/api/v1/diagrams/diag_main/tables/tbl_orders
```

#### Relationship (`relationships`)

```json
{
    "id": "rel_orders_users",
    "name": "fk_orders_user_id",
    "sourceSchema": "public",
    "sourceTableId": "tbl_orders",
    "targetSchema": "public",
    "targetTableId": "tbl_users",
    "sourceFieldId": "fld_user_id",
    "targetFieldId": "fld_id",
    "sourceCardinality": "many",
    "targetCardinality": "one",
    "createdAt": 1766728800000
}
```

#### Dependency (`dependencies`)

```json
{
    "id": "dep_view_orders",
    "schema": "public",
    "tableId": "tbl_orders",
    "dependentSchema": "public",
    "dependentTableId": "view_order_totals",
    "createdAt": 1766728800000
}
```

#### Area (`areas`)

```json
{
    "id": "area_core",
    "name": "Core Domain",
    "x": 60,
    "y": 60,
    "width": 640,
    "height": 420,
    "color": "#3b82f6",
    "order": 0
}
```

#### Custom Type (`custom-types`)

`kind` is either `"enum"` (with `values`) or `"composite"` (with `fields`).

```json
{
    "id": "ct_order_status",
    "schema": "public",
    "name": "order_status",
    "kind": "enum",
    "values": ["pending", "paid", "shipped"],
    "order": 0
}
```

#### Note (`notes`)

```json
{
    "id": "note_1",
    "content": "Partition orders by created_at monthly.",
    "x": 760,
    "y": 100,
    "width": 220,
    "height": 120,
    "color": "#fef08a",
    "order": 0
}
```

---

## Using with Bearer Auth

If the server is started with `API_KEY=my-secret`:

```bash
curl http://localhost:3001/api/v1/diagrams \
  -H "Authorization: Bearer my-secret"
```

Missing or incorrect tokens return `401 Unauthorized`. `GET /api/v1/health` remains accessible without a token for container health checks.
