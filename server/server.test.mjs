import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createChartDBServer } from './server.mjs';

async function startTestServer(options = {}) {
    const instance = createChartDBServer({ dbPath: ':memory:', ...options });
    await new Promise((resolve) => instance.server.listen(0, '127.0.0.1', resolve));
    const { port } = instance.server.address();
    const baseUrl = `http://127.0.0.1:${port}`;
    return {
        ...instance,
        baseUrl,
        api: (route, init) => fetch(`${baseUrl}${route}`, init),
    };
}

test('health endpoint, config, and full diagram CRUD lifecycle', async () => {
    const srv = await startTestServer();
    try {
        // Health check
        const healthRes = await srv.api('/api/v1/health');
        assert.equal(healthRes.status, 200);
        const health = await healthRes.json();
        assert.equal(health.status, 'ok');
        assert.equal(health.storage, 'sqlite');
        assert.equal(health.diagrams, 0);

        // Initial config
        const cfgRes = await srv.api('/api/v1/config');
        assert.equal(cfgRes.status, 200);
        const cfg = await cfgRes.json();
        assert.equal(cfg.defaultDiagramId, '');

        // Update config
        const cfgPatchRes = await srv.api('/api/v1/config', {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                defaultDiagramId: 'diag-1',
                exportActions: ['2026-12-26T00:00:00.000Z'],
            }),
        });
        assert.equal(cfgPatchRes.status, 200);
        const updatedCfg = await cfgPatchRes.json();
        assert.equal(updatedCfg.defaultDiagramId, 'diag-1');
        assert.deepEqual(updatedCfg.exportActions, ['2026-12-26T00:00:00.000Z']);

        // Create diagram with nested entities atomically
        const diagram = {
            id: 'diag-1',
            name: 'Main Schema',
            databaseType: 'postgresql',
            createdAt: '2026-12-26T00:00:00.000Z',
            updatedAt: '2026-12-26T00:00:00.000Z',
            tables: [
                { id: 't1', name: 'users', x: 10, y: 20, fields: [], indexes: [], color: '#fff', isView: false, createdAt: 1 },
            ],
            relationships: [
                { id: 'r2', name: 'z_rel', sourceTableId: 't1', targetTableId: 't1', sourceFieldId: 'a', targetFieldId: 'b', sourceCardinality: 'one', targetCardinality: 'many', createdAt: 1 },
                { id: 'r1', name: 'a_rel', sourceTableId: 't1', targetTableId: 't1', sourceFieldId: 'a', targetFieldId: 'b', sourceCardinality: 'one', targetCardinality: 'many', createdAt: 2 },
            ],
            areas: [{ id: 'a1', name: 'Core', x: 0, y: 0, width: 100, height: 100, color: '#000' }],
            customTypes: [{ id: 'ct1', name: 'role_enum', kind: 'enum', values: ['admin'] }],
            notes: [{ id: 'n1', content: 'hello', x: 5, y: 5, width: 100, height: 80, color: '#ff0' }],
        };

        const createRes = await srv.api('/api/v1/diagrams', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(diagram),
        });
        assert.equal(createRes.status, 201);

        // Fetch hydrated diagram (relationships sorted alphabetically)
        const getRes = await srv.api(
            '/api/v1/diagrams/diag-1?includeTables=true&includeRelationships=true&includeAreas=true&includeCustomTypes=true&includeNotes=true'
        );
        assert.equal(getRes.status, 200);
        const hydrated = await getRes.json();
        assert.equal(hydrated.name, 'Main Schema');
        assert.equal(hydrated.tables.length, 1);
        assert.deepEqual(
            hydrated.relationships.map((r) => r.name),
            ['a_rel', 'z_rel']
        );
        assert.equal(hydrated.areas.length, 1);
        assert.equal(hydrated.customTypes.length, 1);
        assert.equal(hydrated.notes.length, 1);

        // PATCH single table by ID only (matches StorageContext.updateTable)
        const patchTableRes = await srv.api('/api/v1/tables/t1', {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ x: 99, name: 'accounts' }),
        });
        assert.equal(patchTableRes.status, 200);
        const patchedTable = await patchTableRes.json();
        assert.equal(patchedTable.x, 99);
        assert.equal(patchedTable.name, 'accounts');
        assert.equal(patchedTable.diagramId, 'diag-1');

        // PUT upsert table
        const putRes = await srv.api('/api/v1/diagrams/diag-1/tables/t2', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: 't2', name: 'orders', x: 50, y: 60 }),
        });
        assert.equal(putRes.status, 200);
        const putAgainRes = await srv.api('/api/v1/diagrams/diag-1/tables/t2', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: 't2', name: 'orders_v2', x: 55, y: 60 }),
        });
        assert.equal(putAgainRes.status, 200);
        assert.equal((await putAgainRes.json()).name, 'orders_v2');

        // Filter PUT / GET / DELETE
        const filterPut = await srv.api('/api/v1/diagrams/diag-1/filter', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ tableIds: ['t1'] }),
        });
        assert.equal(filterPut.status, 200);
        const filterGet = await srv.api('/api/v1/diagrams/diag-1/filter');
        assert.equal(filterGet.status, 200);
        assert.deepEqual((await filterGet.json()).tableIds, ['t1']);
        assert.equal((await srv.api('/api/v1/diagrams/diag-1/filter', { method: 'DELETE' })).status, 204);
        assert.equal((await srv.api('/api/v1/diagrams/diag-1/filter')).status, 404);

        // Re-ID diagram cascades to child rows & embedded diagramId
        const renameRes = await srv.api('/api/v1/diagrams/diag-1', {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: 'diag-renamed', name: 'Renamed Schema' }),
        });
        assert.equal(renameRes.status, 200);
        const tablesAfterRename = await (await srv.api('/api/v1/diagrams/diag-renamed/tables')).json();
        assert.equal(tablesAfterRename.length, 2);
        assert.equal(tablesAfterRename[0].diagramId, 'diag-renamed');

        // Delete diagram cascades to all children
        assert.equal((await srv.api('/api/v1/diagrams/diag-renamed', { method: 'DELETE' })).status, 204);
        assert.equal((await srv.api('/api/v1/diagrams/diag-renamed')).status, 404);
        assert.equal((await srv.api('/api/v1/tables/t1', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ x: 1 }) })).status, 404);
    } finally {
        await srv.close();
    }
});

test('enforces optional bearer API_KEY while keeping /health public', async () => {
    const srv = await startTestServer({ apiKey: 'super-secret' });
    try {
        assert.equal((await srv.api('/api/v1/health')).status, 200);
        assert.equal((await srv.api('/api/v1/diagrams')).status, 401);
        assert.equal(
            (await srv.api('/api/v1/diagrams', { headers: { Authorization: 'Bearer wrong' } })).status,
            401
        );
        const okRes = await srv.api('/api/v1/diagrams', {
            headers: { Authorization: 'Bearer super-secret' },
        });
        assert.equal(okRes.status, 200);
    } finally {
        await srv.close();
    }
});

test('persists data to SQLite file across server restarts', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chartdb-srv-'));
    const dbPath = path.join(tmpDir, 'test.sqlite');

    try {
        const srv1 = await startTestServer({ dbPath });
        await srv1.api('/api/v1/diagrams', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: 'persist-1', name: 'Durable' }),
        });
        await srv1.close();

        const srv2 = await startTestServer({ dbPath });
        const list = await (await srv2.api('/api/v1/diagrams')).json();
        assert.equal(list.length, 1);
        assert.equal(list[0].id, 'persist-1');
        assert.equal(list[0].name, 'Durable');
        await srv2.close();
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});
