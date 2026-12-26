import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const COLLECTIONS = {
    tables: { tableName: 'db_tables', sortByName: false },
    relationships: { tableName: 'db_relationships', sortByName: true },
    dependencies: { tableName: 'db_dependencies', sortByName: false },
    areas: { tableName: 'areas', sortByName: false },
    'custom-types': { tableName: 'db_custom_types', sortByName: true },
    notes: { tableName: 'notes', sortByName: false },
};

const DIAGRAM_INCLUDE_MAP = [
    { queryKey: 'includeTables', prop: 'tables', collection: 'tables' },
    {
        queryKey: 'includeRelationships',
        prop: 'relationships',
        collection: 'relationships',
    },
    {
        queryKey: 'includeDependencies',
        prop: 'dependencies',
        collection: 'dependencies',
    },
    { queryKey: 'includeAreas', prop: 'areas', collection: 'areas' },
    {
        queryKey: 'includeCustomTypes',
        prop: 'customTypes',
        collection: 'custom-types',
    },
    { queryKey: 'includeNotes', prop: 'notes', collection: 'notes' },
];

class HttpError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

function initDatabase(dbPath) {
    if (dbPath !== ':memory:') {
        fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
    }

    const db = new DatabaseSync(dbPath);
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA foreign_keys = ON;');

    db.exec(`
        CREATE TABLE IF NOT EXISTS config (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            data TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS diagrams (
            id TEXT PRIMARY KEY,
            data TEXT NOT NULL,
            created_at TEXT,
            updated_at TEXT
        );

        CREATE TABLE IF NOT EXISTS diagram_filters (
            diagram_id TEXT PRIMARY KEY,
            data TEXT NOT NULL,
            FOREIGN KEY (diagram_id) REFERENCES diagrams(id) ON DELETE CASCADE ON UPDATE CASCADE
        );

        CREATE TABLE IF NOT EXISTS db_tables (
            id TEXT PRIMARY KEY,
            diagram_id TEXT NOT NULL,
            name TEXT,
            data TEXT NOT NULL,
            FOREIGN KEY (diagram_id) REFERENCES diagrams(id) ON DELETE CASCADE ON UPDATE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_db_tables_diagram_id ON db_tables(diagram_id);

        CREATE TABLE IF NOT EXISTS db_relationships (
            id TEXT PRIMARY KEY,
            diagram_id TEXT NOT NULL,
            name TEXT,
            data TEXT NOT NULL,
            FOREIGN KEY (diagram_id) REFERENCES diagrams(id) ON DELETE CASCADE ON UPDATE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_db_relationships_diagram_id ON db_relationships(diagram_id);

        CREATE TABLE IF NOT EXISTS db_dependencies (
            id TEXT PRIMARY KEY,
            diagram_id TEXT NOT NULL,
            name TEXT,
            data TEXT NOT NULL,
            FOREIGN KEY (diagram_id) REFERENCES diagrams(id) ON DELETE CASCADE ON UPDATE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_db_dependencies_diagram_id ON db_dependencies(diagram_id);

        CREATE TABLE IF NOT EXISTS areas (
            id TEXT PRIMARY KEY,
            diagram_id TEXT NOT NULL,
            name TEXT,
            data TEXT NOT NULL,
            FOREIGN KEY (diagram_id) REFERENCES diagrams(id) ON DELETE CASCADE ON UPDATE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_areas_diagram_id ON areas(diagram_id);

        CREATE TABLE IF NOT EXISTS db_custom_types (
            id TEXT PRIMARY KEY,
            diagram_id TEXT NOT NULL,
            name TEXT,
            data TEXT NOT NULL,
            FOREIGN KEY (diagram_id) REFERENCES diagrams(id) ON DELETE CASCADE ON UPDATE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_db_custom_types_diagram_id ON db_custom_types(diagram_id);

        CREATE TABLE IF NOT EXISTS notes (
            id TEXT PRIMARY KEY,
            diagram_id TEXT NOT NULL,
            name TEXT,
            data TEXT NOT NULL,
            FOREIGN KEY (diagram_id) REFERENCES diagrams(id) ON DELETE CASCADE ON UPDATE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_notes_diagram_id ON notes(diagram_id);
    `);

    const existingConfig = db.prepare('SELECT id FROM config WHERE id = 1').get();
    if (!existingConfig) {
        const firstDiagram = db.prepare('SELECT id FROM diagrams LIMIT 1').get();
        const defaultConfig = {
            id: 1,
            defaultDiagramId: firstDiagram ? firstDiagram.id : '',
        };
        db.prepare('INSERT INTO config (id, data) VALUES (1, ?)').run(
            JSON.stringify(defaultConfig)
        );
    }

    return db;
}

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function safeEqual(a, b) {
    const bufA = Buffer.from(a);
    const bufB = Buffer.from(b);
    if (bufA.length !== bufB.length) {
        return false;
    }
    return crypto.timingSafeEqual(bufA, bufB);
}

function extractDiagramMeta(diagram) {
    const meta = { ...diagram };
    delete meta.tables;
    delete meta.relationships;
    delete meta.dependencies;
    delete meta.areas;
    delete meta.customTypes;
    delete meta.notes;
    return meta;
}

function runInTransaction(db, fn) {
    db.exec('BEGIN IMMEDIATE;');
    try {
        const result = fn();
        db.exec('COMMIT;');
        return result;
    } catch (err) {
        db.exec('ROLLBACK;');
        throw err;
    }
}

function createJsonBodyReader(maxBytes) {
    return async (req) => {
        const chunks = [];
        let total = 0;

        for await (const chunk of req) {
            total += chunk.length;
            if (total > maxBytes) {
                throw new HttpError(413, 'Request body exceeds size limit');
            }
            chunks.push(chunk);
        }

        if (chunks.length === 0) {
            return undefined;
        }

        const raw = Buffer.concat(chunks).toString('utf8');
        if (!raw.trim()) {
            return undefined;
        }

        try {
            return JSON.parse(raw);
        } catch {
            throw new HttpError(400, 'Invalid JSON body');
        }
    };
}

function sendJson(res, status, payload, corsHeaders) {
    const body = JSON.stringify(payload);
    res.writeHead(status, {
        ...corsHeaders,
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
    });
    res.end(body);
}

function sendNoContent(res, corsHeaders) {
    res.writeHead(204, corsHeaders);
    res.end();
}

function listCollectionRows(db, collectionKey, diagramId) {
    const { tableName, sortByName } = COLLECTIONS[collectionKey];
    const rows = db
        .prepare(`SELECT data FROM ${tableName} WHERE diagram_id = ?`)
        .all(diagramId);

    const items = rows.map((row) => JSON.parse(row.data));
    if (sortByName) {
        items.sort((a, b) => String(a.name ?? '').localeCompare(String(b.name ?? '')));
    }
    return items;
}

function insertCollectionItem(db, collectionKey, diagramId, item, { upsert = false } = {}) {
    if (!isPlainObject(item) || typeof item.id !== 'string' || !item.id) {
        throw new HttpError(400, 'Item must be an object with a non-empty string id');
    }

    const { tableName } = COLLECTIONS[collectionKey];
    const record = { ...item, diagramId };
    const name = typeof record.name === 'string' ? record.name : null;
    const serialized = JSON.stringify(record);

    if (upsert) {
        db.prepare(
            `INSERT INTO ${tableName} (id, diagram_id, name, data)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
                 diagram_id = excluded.diagram_id,
                 name = excluded.name,
                 data = excluded.data`
        ).run(record.id, diagramId, name, serialized);
    } else {
        try {
            db.prepare(
                `INSERT INTO ${tableName} (id, diagram_id, name, data) VALUES (?, ?, ?, ?)`
            ).run(record.id, diagramId, name, serialized);
        } catch (err) {
            if (String(err.message).includes('UNIQUE constraint failed')) {
                throw new HttpError(409, `Item '${record.id}' already exists`);
            }
            if (String(err.message).includes('FOREIGN KEY constraint failed')) {
                throw new HttpError(404, `Diagram '${diagramId}' not found`);
            }
            throw err;
        }
    }

    return record;
}

function getCollectionItem(db, collectionKey, diagramId, id) {
    const { tableName } = COLLECTIONS[collectionKey];
    const row = db
        .prepare(`SELECT data FROM ${tableName} WHERE id = ? AND diagram_id = ?`)
        .get(id, diagramId);
    return row ? JSON.parse(row.data) : undefined;
}

function patchCollectionItem(db, collectionKey, id, attributes) {
    if (!isPlainObject(attributes)) {
        throw new HttpError(400, 'Patch body must be a JSON object');
    }

    const { tableName } = COLLECTIONS[collectionKey];
    const row = db
        .prepare(`SELECT diagram_id, data FROM ${tableName} WHERE id = ?`)
        .get(id);

    if (!row) {
        throw new HttpError(404, `Item '${id}' not found`);
    }

    const existing = JSON.parse(row.data);
    const updated = { ...existing, ...attributes };
    const nextId = typeof updated.id === 'string' && updated.id ? updated.id : id;
    const nextDiagramId =
        typeof updated.diagramId === 'string' && updated.diagramId
            ? updated.diagramId
            : row.diagram_id;
    const name = typeof updated.name === 'string' ? updated.name : null;

    updated.id = nextId;
    updated.diagramId = nextDiagramId;

    try {
        db.prepare(
            `UPDATE ${tableName} SET id = ?, diagram_id = ?, name = ?, data = ? WHERE id = ?`
        ).run(nextId, nextDiagramId, name, JSON.stringify(updated), id);
    } catch (err) {
        if (String(err.message).includes('UNIQUE constraint failed')) {
            throw new HttpError(409, `Item '${nextId}' already exists`);
        }
        if (String(err.message).includes('FOREIGN KEY constraint failed')) {
            throw new HttpError(404, `Diagram '${nextDiagramId}' not found`);
        }
        throw err;
    }

    return updated;
}

function hydrateDiagram(db, row, searchParams) {
    const diagram = JSON.parse(row.data);
    for (const { queryKey, prop, collection } of DIAGRAM_INCLUDE_MAP) {
        if (searchParams.get(queryKey) === 'true') {
            diagram[prop] = listCollectionRows(db, collection, row.id);
        }
    }
    return diagram;
}

function isDiagramOwnedByConflict(err) {
    const msg = String(err.message);
    if (msg.includes('UNIQUE constraint failed')) {
        return new HttpError(409, 'Resource already exists');
    }
    if (msg.includes('FOREIGN KEY constraint failed')) {
        return new HttpError(404, 'Referenced diagram not found');
    }
    return err;
}

function parsePathSegments(pathname) {
    return pathname
        .split('/')
        .filter(Boolean)
        .map((segment) => {
            try {
                return decodeURIComponent(segment);
            } catch {
                throw new HttpError(400, 'Malformed URL path');
            }
        });
}

export function createChartDBServer(options = {}) {
    const dbPath = options.dbPath ?? process.env.DB_PATH ?? './data/chartdb.sqlite';
    const apiKey = options.apiKey ?? process.env.API_KEY ?? '';
    const corsOrigin = options.corsOrigin ?? process.env.CORS_ORIGIN ?? '*';
    const maxBodyBytes =
        Number(options.maxBodyBytes ?? process.env.MAX_BODY_BYTES) || 10 * 1024 * 1024;

    const db = initDatabase(dbPath);
    const readJson = createJsonBodyReader(maxBodyBytes);

    const corsHeaders = {
        'Access-Control-Allow-Origin': corsOrigin,
        'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization',
        'Access-Control-Max-Age': '86400',
    };

    const server = http.createServer(async (req, res) => {
        try {
            const method = (req.method ?? 'GET').toUpperCase();
            if (method === 'OPTIONS') {
                sendNoContent(res, corsHeaders);
                return;
            }

            const url = new URL(req.url ?? '/', 'http://localhost');
            const segments = parsePathSegments(url.pathname);

            // Public health check: GET /api/v1/health or GET /health
            if (
                method === 'GET' &&
                ((segments.length === 1 && segments[0] === 'health') ||
                    (segments.length === 3 &&
                        segments[0] === 'api' &&
                        segments[1] === 'v1' &&
                        segments[2] === 'health'))
            ) {
                const countRow = db.prepare('SELECT COUNT(*) AS count FROM diagrams').get();
                sendJson(
                    res,
                    200,
                    {
                        status: 'ok',
                        storage: 'sqlite',
                        diagrams: Number(countRow?.count ?? 0),
                    },
                    corsHeaders
                );
                return;
            }

            if (segments[0] !== 'api' || segments[1] !== 'v1') {
                throw new HttpError(404, 'Not found');
            }

            // Optional bearer token auth
            if (apiKey) {
                const authHeader = req.headers.authorization ?? '';
                const expected = `Bearer ${apiKey}`;
                if (!safeEqual(authHeader, expected)) {
                    throw new HttpError(401, 'Unauthorized');
                }
            }

            const rest = segments.slice(2);

            // /api/v1/config
            if (rest.length === 1 && rest[0] === 'config') {
                if (method === 'GET') {
                    const row = db.prepare('SELECT data FROM config WHERE id = 1').get();
                    if (!row) {
                        throw new HttpError(404, 'Config not found');
                    }
                    sendJson(res, 200, JSON.parse(row.data), corsHeaders);
                    return;
                }

                if (method === 'PATCH') {
                    const patch = await readJson(req);
                    if (!isPlainObject(patch)) {
                        throw new HttpError(400, 'Config patch must be a JSON object');
                    }
                    const row = db.prepare('SELECT data FROM config WHERE id = 1').get();
                    const existing = row ? JSON.parse(row.data) : { id: 1, defaultDiagramId: '' };
                    const updated = { ...existing, ...patch, id: 1 };
                    db.prepare(
                        `INSERT INTO config (id, data) VALUES (1, ?)
                         ON CONFLICT(id) DO UPDATE SET data = excluded.data`
                    ).run(JSON.stringify(updated));
                    sendJson(res, 200, updated, corsHeaders);
                    return;
                }

                throw new HttpError(405, 'Method not allowed');
            }

            // /api/v1/diagrams
            if (rest.length === 1 && rest[0] === 'diagrams') {
                if (method === 'GET') {
                    const rows = db.prepare('SELECT id, data FROM diagrams').all();
                    const diagrams = rows.map((row) =>
                        hydrateDiagram(db, row, url.searchParams)
                    );
                    sendJson(res, 200, diagrams, corsHeaders);
                    return;
                }

                if (method === 'POST') {
                    const body = await readJson(req);
                    if (!isPlainObject(body) || typeof body.id !== 'string' || !body.id) {
                        throw new HttpError(
                            400,
                            'Diagram must be an object with a non-empty string id'
                        );
                    }

                    const meta = extractDiagramMeta(body);
                    try {
                        runInTransaction(db, () => {
                            db.prepare(
                                `INSERT INTO diagrams (id, data, created_at, updated_at)
                                 VALUES (?, ?, ?, ?)`
                            ).run(
                                meta.id,
                                JSON.stringify(meta),
                                typeof meta.createdAt === 'string' ? meta.createdAt : null,
                                typeof meta.updatedAt === 'string' ? meta.updatedAt : null
                            );

                            for (const { prop, collection } of DIAGRAM_INCLUDE_MAP) {
                                const items = Array.isArray(body[prop]) ? body[prop] : [];
                                for (const item of items) {
                                    insertCollectionItem(db, collection, meta.id, item);
                                }
                            }
                        });
                    } catch (err) {
                        throw isDiagramOwnedByConflict(err);
                    }

                    sendJson(res, 201, meta, corsHeaders);
                    return;
                }

                throw new HttpError(405, 'Method not allowed');
            }

            // /api/v1/diagrams/:diagramId
            if (rest.length === 2 && rest[0] === 'diagrams') {
                const diagramId = rest[1];

                if (method === 'GET') {
                    const row = db
                        .prepare('SELECT id, data FROM diagrams WHERE id = ?')
                        .get(diagramId);
                    if (!row) {
                        throw new HttpError(404, 'Diagram not found');
                    }
                    sendJson(res, 200, hydrateDiagram(db, row, url.searchParams), corsHeaders);
                    return;
                }

                if (method === 'PATCH') {
                    const attributes = await readJson(req);
                    if (!isPlainObject(attributes)) {
                        throw new HttpError(400, 'Diagram patch must be a JSON object');
                    }

                    const updated = runInTransaction(db, () => {
                        const row = db
                            .prepare('SELECT id, data FROM diagrams WHERE id = ?')
                            .get(diagramId);
                        if (!row) {
                            throw new HttpError(404, 'Diagram not found');
                        }

                        const existing = JSON.parse(row.data);
                        const merged = extractDiagramMeta({ ...existing, ...attributes });
                        const nextId =
                            typeof merged.id === 'string' && merged.id ? merged.id : diagramId;
                        merged.id = nextId;

                        try {
                            db.prepare(
                                `UPDATE diagrams
                                 SET id = ?, data = ?, created_at = ?, updated_at = ?
                                 WHERE id = ?`
                            ).run(
                                nextId,
                                JSON.stringify(merged),
                                typeof merged.createdAt === 'string' ? merged.createdAt : null,
                                typeof merged.updatedAt === 'string' ? merged.updatedAt : null,
                                diagramId
                            );
                        } catch (err) {
                            throw isDiagramOwnedByConflict(err);
                        }

                        // Keep embedded diagramId inside JSON payloads in sync when diagram ID changes
                        if (nextId !== diagramId) {
                            for (const { tableName } of Object.values(COLLECTIONS)) {
                                const childRows = db
                                    .prepare(`SELECT id, data FROM ${tableName} WHERE diagram_id = ?`)
                                    .all(nextId);
                                const updateChild = db.prepare(
                                    `UPDATE ${tableName} SET data = ? WHERE id = ?`
                                );
                                for (const child of childRows) {
                                    const parsed = JSON.parse(child.data);
                                    parsed.diagramId = nextId;
                                    updateChild.run(JSON.stringify(parsed), child.id);
                                }
                            }
                            const filterRow = db
                                .prepare('SELECT data FROM diagram_filters WHERE diagram_id = ?')
                                .get(nextId);
                            if (filterRow) {
                                const parsed = JSON.parse(filterRow.data);
                                parsed.diagramId = nextId;
                                db.prepare(
                                    'UPDATE diagram_filters SET data = ? WHERE diagram_id = ?'
                                ).run(JSON.stringify(parsed), nextId);
                            }
                        }

                        return merged;
                    });

                    sendJson(res, 200, updated, corsHeaders);
                    return;
                }

                if (method === 'DELETE') {
                    db.prepare('DELETE FROM diagrams WHERE id = ?').run(diagramId);
                    sendNoContent(res, corsHeaders);
                    return;
                }

                throw new HttpError(405, 'Method not allowed');
            }

            // /api/v1/diagrams/:diagramId/filter
            if (rest.length === 3 && rest[0] === 'diagrams' && rest[2] === 'filter') {
                const diagramId = rest[1];

                if (method === 'GET') {
                    const row = db
                        .prepare('SELECT data FROM diagram_filters WHERE diagram_id = ?')
                        .get(diagramId);
                    if (!row) {
                        throw new HttpError(404, 'Diagram filter not found');
                    }
                    sendJson(res, 200, JSON.parse(row.data), corsHeaders);
                    return;
                }

                if (method === 'PUT') {
                    const body = await readJson(req);
                    if (!isPlainObject(body)) {
                        throw new HttpError(400, 'Filter body must be a JSON object');
                    }
                    const record = { ...body, diagramId };
                    try {
                        db.prepare(
                            `INSERT INTO diagram_filters (diagram_id, data) VALUES (?, ?)
                             ON CONFLICT(diagram_id) DO UPDATE SET data = excluded.data`
                        ).run(diagramId, JSON.stringify(record));
                    } catch (err) {
                        throw isDiagramOwnedByConflict(err);
                    }
                    sendJson(res, 200, record, corsHeaders);
                    return;
                }

                if (method === 'DELETE') {
                    db.prepare('DELETE FROM diagram_filters WHERE diagram_id = ?').run(diagramId);
                    sendNoContent(res, corsHeaders);
                    return;
                }

                throw new HttpError(405, 'Method not allowed');
            }

            // /api/v1/diagrams/:diagramId/:collection
            if (rest.length === 3 && rest[0] === 'diagrams' && rest[2] in COLLECTIONS) {
                const diagramId = rest[1];
                const collection = rest[2];
                const { tableName } = COLLECTIONS[collection];

                if (method === 'GET') {
                    sendJson(res, 200, listCollectionRows(db, collection, diagramId), corsHeaders);
                    return;
                }

                if (method === 'POST') {
                    const body = await readJson(req);
                    const created = insertCollectionItem(db, collection, diagramId, body, {
                        upsert: false,
                    });
                    sendJson(res, 201, created, corsHeaders);
                    return;
                }

                if (method === 'DELETE') {
                    db.prepare(`DELETE FROM ${tableName} WHERE diagram_id = ?`).run(diagramId);
                    sendNoContent(res, corsHeaders);
                    return;
                }

                throw new HttpError(405, 'Method not allowed');
            }

            // /api/v1/diagrams/:diagramId/:collection/:id
            if (rest.length === 4 && rest[0] === 'diagrams' && rest[2] in COLLECTIONS) {
                const diagramId = rest[1];
                const collection = rest[2];
                const itemId = rest[3];
                const { tableName } = COLLECTIONS[collection];

                if (method === 'GET') {
                    const item = getCollectionItem(db, collection, diagramId, itemId);
                    if (!item) {
                        throw new HttpError(404, 'Item not found');
                    }
                    sendJson(res, 200, item, corsHeaders);
                    return;
                }

                if (method === 'PUT') {
                    const body = await readJson(req);
                    if (!isPlainObject(body)) {
                        throw new HttpError(400, 'Item body must be a JSON object');
                    }
                    try {
                        const saved = insertCollectionItem(
                            db,
                            collection,
                            diagramId,
                            { ...body, id: itemId },
                            { upsert: true }
                        );
                        sendJson(res, 200, saved, corsHeaders);
                    } catch (err) {
                        throw isDiagramOwnedByConflict(err);
                    }
                    return;
                }

                if (method === 'DELETE') {
                    db.prepare(`DELETE FROM ${tableName} WHERE id = ? AND diagram_id = ?`).run(
                        itemId,
                        diagramId
                    );
                    sendNoContent(res, corsHeaders);
                    return;
                }

                throw new HttpError(405, 'Method not allowed');
            }

            // /api/v1/:collection/:id  (matches StorageContext.update*({ id, attributes }))
            if (rest.length === 2 && rest[0] in COLLECTIONS) {
                const collection = rest[0];
                const itemId = rest[1];

                if (method === 'PATCH') {
                    const attributes = await readJson(req);
                    const updated = patchCollectionItem(db, collection, itemId, attributes);
                    sendJson(res, 200, updated, corsHeaders);
                    return;
                }

                throw new HttpError(405, 'Method not allowed');
            }

            throw new HttpError(404, 'Not found');
        } catch (err) {
            if (err instanceof HttpError) {
                sendJson(res, err.status, { error: err.message }, corsHeaders);
                return;
            }
            console.error('[chartdb-server] Unhandled error:', err);
            sendJson(res, 500, { error: 'Internal server error' }, corsHeaders);
        }
    });

    return {
        server,
        db,
        close: () =>
            new Promise((resolve) => {
                server.close(() => {
                    db.close();
                    resolve();
                });
            }),
    };
}

const isMain =
    process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
    const port = Number(process.env.PORT ?? 3001);
    const host = process.env.HOST ?? '0.0.0.0';
    const dbPath = process.env.DB_PATH ?? './data/chartdb.sqlite';
    const apiKey = process.env.API_KEY ?? '';
    const corsOrigin = process.env.CORS_ORIGIN ?? '*';

    const instance = createChartDBServer({ dbPath, apiKey, corsOrigin });

    instance.server.listen(port, host, () => {
        console.log(
            `[chartdb-server] listening on http://${host}:${port} (db: ${path.resolve(dbPath)}, auth: ${apiKey ? 'bearer' : 'none'})`
        );
    });

    const shutdown = (signal) => {
        console.log(`[chartdb-server] received ${signal}, shutting down...`);
        instance.close().then(() => process.exit(0));
    };

    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('SIGTERM', () => shutdown('SIGTERM'));
}
