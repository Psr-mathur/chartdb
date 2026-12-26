import React, { useCallback, useEffect, useMemo, useRef } from 'react';
import type { StorageContext } from './storage-context';
import { storageContext } from './storage-context';
import type { Diagram } from '@/lib/domain/diagram';
import type { DBTable } from '@/lib/domain/db-table';
import type { DBRelationship } from '@/lib/domain/db-relationship';
import type { ChartDBConfig } from '@/lib/domain/config';
import type { DBDependency } from '@/lib/domain/db-dependency';
import type { Area } from '@/lib/domain/area';
import type { DBCustomType } from '@/lib/domain/db-custom-type';
import type { DiagramFilter } from '@/lib/domain/diagram-filter/diagram-filter';
import type { Note } from '@/lib/domain/note';

type CollectionName =
    | 'tables'
    | 'relationships'
    | 'dependencies'
    | 'areas'
    | 'custom-types'
    | 'notes';

interface PendingPatch {
    collection: CollectionName;
    id: string;
    attributes: Record<string, unknown>;
    waiters: Array<{
        resolve: () => void;
        reject: (err: unknown) => void;
    }>;
    timer: ReturnType<typeof setTimeout>;
}

const PATCH_DEBOUNCE_MS = 120;

function normalizeApiBaseUrl(rawUrl: string): string {
    const trimmed = rawUrl.trim().replace(/\/+$/, '');
    if (!trimmed) {
        return '';
    }
    return trimmed.endsWith('/api/v1') ? trimmed : `${trimmed}/api/v1`;
}

function reviveDate(value: unknown): Date {
    if (value instanceof Date) {
        return value;
    }
    if (typeof value === 'string' || typeof value === 'number') {
        return new Date(value);
    }
    return new Date();
}

function reviveDiagram(diagram: Diagram): Diagram {
    return {
        ...diagram,
        createdAt: reviveDate(diagram.createdAt),
        updatedAt: reviveDate(diagram.updatedAt),
    };
}

function reviveConfig(config: ChartDBConfig): ChartDBConfig {
    return {
        ...config,
        exportActions: Array.isArray(config.exportActions)
            ? config.exportActions.map(reviveDate)
            : config.exportActions,
    };
}

function buildIncludeQuery(options?: {
    includeTables?: boolean;
    includeRelationships?: boolean;
    includeDependencies?: boolean;
    includeAreas?: boolean;
    includeCustomTypes?: boolean;
    includeNotes?: boolean;
}): string {
    if (!options) {
        return '';
    }

    const params = new URLSearchParams();
    if (options.includeTables) params.set('includeTables', 'true');
    if (options.includeRelationships)
        params.set('includeRelationships', 'true');
    if (options.includeDependencies) params.set('includeDependencies', 'true');
    if (options.includeAreas) params.set('includeAreas', 'true');
    if (options.includeCustomTypes) params.set('includeCustomTypes', 'true');
    if (options.includeNotes) params.set('includeNotes', 'true');

    const query = params.toString();
    return query ? `?${query}` : '';
}

export interface RemoteStorageProviderProps {
    apiUrl: string;
    apiKey?: string;
}

export const RemoteStorageProvider: React.FC<
    React.PropsWithChildren<RemoteStorageProviderProps>
> = ({ children, apiUrl, apiKey }) => {
    const baseUrl = useMemo(() => normalizeApiBaseUrl(apiUrl), [apiUrl]);
    const pendingPatchesRef = useRef<Map<string, PendingPatch>>(new Map());

    const buildHeaders = useCallback(
        (hasBody: boolean): Record<string, string> => {
            const headers: Record<string, string> = {};
            if (hasBody) {
                headers['Content-Type'] = 'application/json';
            }
            if (apiKey) {
                headers.Authorization = `Bearer ${apiKey}`;
            }
            return headers;
        },
        [apiKey]
    );

    const request = useCallback(
        async <T,>(
            path: string,
            options: {
                method?: string;
                body?: unknown;
                allowNotFound?: boolean;
                keepalive?: boolean;
            } = {}
        ): Promise<T | undefined> => {
            const method = options.method ?? 'GET';
            const hasBody = options.body !== undefined;
            const res = await fetch(`${baseUrl}${path}`, {
                method,
                headers: buildHeaders(hasBody),
                body: hasBody ? JSON.stringify(options.body) : undefined,
                keepalive: options.keepalive,
            });

            if (options.allowNotFound && res.status === 404) {
                return undefined;
            }

            if (res.status === 204) {
                return undefined;
            }

            if (!res.ok) {
                let message = `Storage API error (${res.status})`;
                try {
                    const errBody = (await res.json()) as { error?: string };
                    if (errBody?.error) {
                        message = errBody.error;
                    }
                } catch {
                    // ignore non-JSON error body
                }
                throw new Error(message);
            }

            return (await res.json()) as T;
        },
        [baseUrl, buildHeaders]
    );

    const flushPatchKey = useCallback(
        async (key: string, keepalive = false): Promise<void> => {
            const entry = pendingPatchesRef.current.get(key);
            if (!entry) {
                return;
            }

            clearTimeout(entry.timer);
            pendingPatchesRef.current.delete(key);

            try {
                await request(
                    `/${entry.collection}/${encodeURIComponent(entry.id)}`,
                    {
                        method: 'PATCH',
                        body: entry.attributes,
                        keepalive,
                    }
                );
                for (const waiter of entry.waiters) {
                    waiter.resolve();
                }
            } catch (err) {
                for (const waiter of entry.waiters) {
                    waiter.reject(err);
                }
            }
        },
        [request]
    );

    const flushAllPatches = useCallback(
        async (keepalive = false): Promise<void> => {
            const keys = Array.from(pendingPatchesRef.current.keys());
            await Promise.all(keys.map((key) => flushPatchKey(key, keepalive)));
        },
        [flushPatchKey]
    );

    const flushCollectionPatches = useCallback(
        async (collection: CollectionName): Promise<void> => {
            const keys = Array.from(pendingPatchesRef.current.keys()).filter(
                (key) => key.startsWith(`${collection}:`)
            );
            await Promise.all(keys.map((key) => flushPatchKey(key)));
        },
        [flushPatchKey]
    );

    const enqueuePatch = useCallback(
        (
            collection: CollectionName,
            id: string,
            attributes: Record<string, unknown>
        ): Promise<void> => {
            const key = `${collection}:${id}`;
            return new Promise<void>((resolve, reject) => {
                const existing = pendingPatchesRef.current.get(key);
                if (existing) {
                    clearTimeout(existing.timer);
                    existing.attributes = {
                        ...existing.attributes,
                        ...attributes,
                    };
                    existing.waiters.push({ resolve, reject });
                    existing.timer = setTimeout(() => {
                        void flushPatchKey(key);
                    }, PATCH_DEBOUNCE_MS);
                    return;
                }

                const entry: PendingPatch = {
                    collection,
                    id,
                    attributes: { ...attributes },
                    waiters: [{ resolve, reject }],
                    timer: setTimeout(() => {
                        void flushPatchKey(key);
                    }, PATCH_DEBOUNCE_MS),
                };
                pendingPatchesRef.current.set(key, entry);
            });
        },
        [flushPatchKey]
    );

    useEffect(() => {
        const handlePageHide = () => {
            void flushAllPatches(true);
        };
        const handleVisibilityChange = () => {
            if (document.visibilityState === 'hidden') {
                void flushAllPatches(true);
            }
        };

        window.addEventListener('pagehide', handlePageHide);
        document.addEventListener('visibilitychange', handleVisibilityChange);

        return () => {
            window.removeEventListener('pagehide', handlePageHide);
            document.removeEventListener(
                'visibilitychange',
                handleVisibilityChange
            );
            void flushAllPatches(true);
        };
    }, [flushAllPatches]);

    const encodeId = (id: string) => encodeURIComponent(id);

    // Config operations
    const getConfig: StorageContext['getConfig'] = useCallback(async () => {
        const config = await request<ChartDBConfig>('/config', {
            allowNotFound: true,
        });
        return config ? reviveConfig(config) : undefined;
    }, [request]);

    const updateConfig: StorageContext['updateConfig'] = useCallback(
        async (config) => {
            await request('/config', {
                method: 'PATCH',
                body: config,
            });
        },
        [request]
    );

    // Diagram filter operations
    const getDiagramFilter: StorageContext['getDiagramFilter'] = useCallback(
        async (diagramId) => {
            return await request<DiagramFilter>(
                `/diagrams/${encodeId(diagramId)}/filter`,
                { allowNotFound: true }
            );
        },
        [request]
    );

    const updateDiagramFilter: StorageContext['updateDiagramFilter'] =
        useCallback(
            async (diagramId, filter) => {
                await request(`/diagrams/${encodeId(diagramId)}/filter`, {
                    method: 'PUT',
                    body: filter,
                });
            },
            [request]
        );

    const deleteDiagramFilter: StorageContext['deleteDiagramFilter'] =
        useCallback(
            async (diagramId) => {
                await request(`/diagrams/${encodeId(diagramId)}/filter`, {
                    method: 'DELETE',
                });
            },
            [request]
        );

    // Diagram operations
    const addDiagram: StorageContext['addDiagram'] = useCallback(
        async ({ diagram }) => {
            await request('/diagrams', {
                method: 'POST',
                body: diagram,
            });
        },
        [request]
    );

    const listDiagrams: StorageContext['listDiagrams'] = useCallback(
        async (options) => {
            await flushAllPatches();
            const diagrams = await request<Diagram[]>(
                `/diagrams${buildIncludeQuery(options)}`
            );
            return (diagrams ?? []).map(reviveDiagram);
        },
        [flushAllPatches, request]
    );

    const getDiagram: StorageContext['getDiagram'] = useCallback(
        async (id, options) => {
            await flushAllPatches();
            const diagram = await request<Diagram>(
                `/diagrams/${encodeId(id)}${buildIncludeQuery(options)}`,
                { allowNotFound: true }
            );
            return diagram ? reviveDiagram(diagram) : undefined;
        },
        [flushAllPatches, request]
    );

    const updateDiagram: StorageContext['updateDiagram'] = useCallback(
        async ({ id, attributes }) => {
            await flushAllPatches();
            await request(`/diagrams/${encodeId(id)}`, {
                method: 'PATCH',
                body: attributes,
            });
        },
        [flushAllPatches, request]
    );

    const deleteDiagram: StorageContext['deleteDiagram'] = useCallback(
        async (id) => {
            await flushAllPatches();
            await request(`/diagrams/${encodeId(id)}`, {
                method: 'DELETE',
            });
        },
        [flushAllPatches, request]
    );

    // Table operations
    const addTable: StorageContext['addTable'] = useCallback(
        async ({ diagramId, table }) => {
            await request(`/diagrams/${encodeId(diagramId)}/tables`, {
                method: 'POST',
                body: table,
            });
        },
        [request]
    );

    const getTable: StorageContext['getTable'] = useCallback(
        async ({ diagramId, id }) => {
            await flushPatchKey(`tables:${id}`);
            return await request<DBTable>(
                `/diagrams/${encodeId(diagramId)}/tables/${encodeId(id)}`,
                { allowNotFound: true }
            );
        },
        [flushPatchKey, request]
    );

    const updateTable: StorageContext['updateTable'] = useCallback(
        ({ id, attributes }) =>
            enqueuePatch(
                'tables',
                id,
                attributes as unknown as Record<string, unknown>
            ),
        [enqueuePatch]
    );

    const putTable: StorageContext['putTable'] = useCallback(
        async ({ diagramId, table }) => {
            await flushPatchKey(`tables:${table.id}`);
            await request(
                `/diagrams/${encodeId(diagramId)}/tables/${encodeId(table.id)}`,
                {
                    method: 'PUT',
                    body: table,
                }
            );
        },
        [flushPatchKey, request]
    );

    const deleteTable: StorageContext['deleteTable'] = useCallback(
        async ({ diagramId, id }) => {
            const key = `tables:${id}`;
            const pending = pendingPatchesRef.current.get(key);
            if (pending) {
                clearTimeout(pending.timer);
                pendingPatchesRef.current.delete(key);
                for (const waiter of pending.waiters) {
                    waiter.resolve();
                }
            }
            await request(
                `/diagrams/${encodeId(diagramId)}/tables/${encodeId(id)}`,
                { method: 'DELETE' }
            );
        },
        [request]
    );

    const listTables: StorageContext['listTables'] = useCallback(
        async (diagramId) => {
            await flushCollectionPatches('tables');
            return (
                (await request<DBTable[]>(
                    `/diagrams/${encodeId(diagramId)}/tables`
                )) ?? []
            );
        },
        [flushCollectionPatches, request]
    );

    const deleteDiagramTables: StorageContext['deleteDiagramTables'] =
        useCallback(
            async (diagramId) => {
                await flushCollectionPatches('tables');
                await request(`/diagrams/${encodeId(diagramId)}/tables`, {
                    method: 'DELETE',
                });
            },
            [flushCollectionPatches, request]
        );

    // Relationship operations
    const addRelationship: StorageContext['addRelationship'] = useCallback(
        async ({ diagramId, relationship }) => {
            await request(`/diagrams/${encodeId(diagramId)}/relationships`, {
                method: 'POST',
                body: relationship,
            });
        },
        [request]
    );

    const getRelationship: StorageContext['getRelationship'] = useCallback(
        async ({ diagramId, id }) => {
            await flushPatchKey(`relationships:${id}`);
            return await request<DBRelationship>(
                `/diagrams/${encodeId(diagramId)}/relationships/${encodeId(id)}`,
                { allowNotFound: true }
            );
        },
        [flushPatchKey, request]
    );

    const updateRelationship: StorageContext['updateRelationship'] =
        useCallback(
            ({ id, attributes }) =>
                enqueuePatch(
                    'relationships',
                    id,
                    attributes as unknown as Record<string, unknown>
                ),
            [enqueuePatch]
        );

    const deleteRelationship: StorageContext['deleteRelationship'] =
        useCallback(
            async ({ diagramId, id }) => {
                await flushPatchKey(`relationships:${id}`);
                await request(
                    `/diagrams/${encodeId(diagramId)}/relationships/${encodeId(id)}`,
                    { method: 'DELETE' }
                );
            },
            [flushPatchKey, request]
        );

    const listRelationships: StorageContext['listRelationships'] = useCallback(
        async (diagramId) => {
            await flushCollectionPatches('relationships');
            return (
                (await request<DBRelationship[]>(
                    `/diagrams/${encodeId(diagramId)}/relationships`
                )) ?? []
            );
        },
        [flushCollectionPatches, request]
    );

    const deleteDiagramRelationships: StorageContext['deleteDiagramRelationships'] =
        useCallback(
            async (diagramId) => {
                await flushCollectionPatches('relationships');
                await request(
                    `/diagrams/${encodeId(diagramId)}/relationships`,
                    { method: 'DELETE' }
                );
            },
            [flushCollectionPatches, request]
        );

    // Dependency operations
    const addDependency: StorageContext['addDependency'] = useCallback(
        async ({ diagramId, dependency }) => {
            await request(`/diagrams/${encodeId(diagramId)}/dependencies`, {
                method: 'POST',
                body: dependency,
            });
        },
        [request]
    );

    const getDependency: StorageContext['getDependency'] = useCallback(
        async ({ diagramId, id }) => {
            await flushPatchKey(`dependencies:${id}`);
            return await request<DBDependency>(
                `/diagrams/${encodeId(diagramId)}/dependencies/${encodeId(id)}`,
                { allowNotFound: true }
            );
        },
        [flushPatchKey, request]
    );

    const updateDependency: StorageContext['updateDependency'] = useCallback(
        ({ id, attributes }) =>
            enqueuePatch(
                'dependencies',
                id,
                attributes as unknown as Record<string, unknown>
            ),
        [enqueuePatch]
    );

    const deleteDependency: StorageContext['deleteDependency'] = useCallback(
        async ({ diagramId, id }) => {
            await flushPatchKey(`dependencies:${id}`);
            await request(
                `/diagrams/${encodeId(diagramId)}/dependencies/${encodeId(id)}`,
                { method: 'DELETE' }
            );
        },
        [flushPatchKey, request]
    );

    const listDependencies: StorageContext['listDependencies'] = useCallback(
        async (diagramId) => {
            await flushCollectionPatches('dependencies');
            return (
                (await request<DBDependency[]>(
                    `/diagrams/${encodeId(diagramId)}/dependencies`
                )) ?? []
            );
        },
        [flushCollectionPatches, request]
    );

    const deleteDiagramDependencies: StorageContext['deleteDiagramDependencies'] =
        useCallback(
            async (diagramId) => {
                await flushCollectionPatches('dependencies');
                await request(`/diagrams/${encodeId(diagramId)}/dependencies`, {
                    method: 'DELETE',
                });
            },
            [flushCollectionPatches, request]
        );

    // Area operations
    const addArea: StorageContext['addArea'] = useCallback(
        async ({ diagramId, area }) => {
            await request(`/diagrams/${encodeId(diagramId)}/areas`, {
                method: 'POST',
                body: area,
            });
        },
        [request]
    );

    const getArea: StorageContext['getArea'] = useCallback(
        async ({ diagramId, id }) => {
            await flushPatchKey(`areas:${id}`);
            return await request<Area>(
                `/diagrams/${encodeId(diagramId)}/areas/${encodeId(id)}`,
                { allowNotFound: true }
            );
        },
        [flushPatchKey, request]
    );

    const updateArea: StorageContext['updateArea'] = useCallback(
        ({ id, attributes }) =>
            enqueuePatch(
                'areas',
                id,
                attributes as unknown as Record<string, unknown>
            ),
        [enqueuePatch]
    );

    const deleteArea: StorageContext['deleteArea'] = useCallback(
        async ({ diagramId, id }) => {
            await flushPatchKey(`areas:${id}`);
            await request(
                `/diagrams/${encodeId(diagramId)}/areas/${encodeId(id)}`,
                { method: 'DELETE' }
            );
        },
        [flushPatchKey, request]
    );

    const listAreas: StorageContext['listAreas'] = useCallback(
        async (diagramId) => {
            await flushCollectionPatches('areas');
            return (
                (await request<Area[]>(
                    `/diagrams/${encodeId(diagramId)}/areas`
                )) ?? []
            );
        },
        [flushCollectionPatches, request]
    );

    const deleteDiagramAreas: StorageContext['deleteDiagramAreas'] =
        useCallback(
            async (diagramId) => {
                await flushCollectionPatches('areas');
                await request(`/diagrams/${encodeId(diagramId)}/areas`, {
                    method: 'DELETE',
                });
            },
            [flushCollectionPatches, request]
        );

    // Custom type operations
    const addCustomType: StorageContext['addCustomType'] = useCallback(
        async ({ diagramId, customType }) => {
            await request(`/diagrams/${encodeId(diagramId)}/custom-types`, {
                method: 'POST',
                body: customType,
            });
        },
        [request]
    );

    const getCustomType: StorageContext['getCustomType'] = useCallback(
        async ({ diagramId, id }) => {
            await flushPatchKey(`custom-types:${id}`);
            return await request<DBCustomType>(
                `/diagrams/${encodeId(diagramId)}/custom-types/${encodeId(id)}`,
                { allowNotFound: true }
            );
        },
        [flushPatchKey, request]
    );

    const updateCustomType: StorageContext['updateCustomType'] = useCallback(
        ({ id, attributes }) =>
            enqueuePatch(
                'custom-types',
                id,
                attributes as unknown as Record<string, unknown>
            ),
        [enqueuePatch]
    );

    const deleteCustomType: StorageContext['deleteCustomType'] = useCallback(
        async ({ diagramId, id }) => {
            await flushPatchKey(`custom-types:${id}`);
            await request(
                `/diagrams/${encodeId(diagramId)}/custom-types/${encodeId(id)}`,
                { method: 'DELETE' }
            );
        },
        [flushPatchKey, request]
    );

    const listCustomTypes: StorageContext['listCustomTypes'] = useCallback(
        async (diagramId) => {
            await flushCollectionPatches('custom-types');
            return (
                (await request<DBCustomType[]>(
                    `/diagrams/${encodeId(diagramId)}/custom-types`
                )) ?? []
            );
        },
        [flushCollectionPatches, request]
    );

    const deleteDiagramCustomTypes: StorageContext['deleteDiagramCustomTypes'] =
        useCallback(
            async (diagramId) => {
                await flushCollectionPatches('custom-types');
                await request(`/diagrams/${encodeId(diagramId)}/custom-types`, {
                    method: 'DELETE',
                });
            },
            [flushCollectionPatches, request]
        );

    // Note operations
    const addNote: StorageContext['addNote'] = useCallback(
        async ({ diagramId, note }) => {
            await request(`/diagrams/${encodeId(diagramId)}/notes`, {
                method: 'POST',
                body: note,
            });
        },
        [request]
    );

    const getNote: StorageContext['getNote'] = useCallback(
        async ({ diagramId, id }) => {
            await flushPatchKey(`notes:${id}`);
            return await request<Note>(
                `/diagrams/${encodeId(diagramId)}/notes/${encodeId(id)}`,
                { allowNotFound: true }
            );
        },
        [flushPatchKey, request]
    );

    const updateNote: StorageContext['updateNote'] = useCallback(
        ({ id, attributes }) =>
            enqueuePatch(
                'notes',
                id,
                attributes as unknown as Record<string, unknown>
            ),
        [enqueuePatch]
    );

    const deleteNote: StorageContext['deleteNote'] = useCallback(
        async ({ diagramId, id }) => {
            await flushPatchKey(`notes:${id}`);
            await request(
                `/diagrams/${encodeId(diagramId)}/notes/${encodeId(id)}`,
                { method: 'DELETE' }
            );
        },
        [flushPatchKey, request]
    );

    const listNotes: StorageContext['listNotes'] = useCallback(
        async (diagramId) => {
            await flushCollectionPatches('notes');
            return (
                (await request<Note[]>(
                    `/diagrams/${encodeId(diagramId)}/notes`
                )) ?? []
            );
        },
        [flushCollectionPatches, request]
    );

    const deleteDiagramNotes: StorageContext['deleteDiagramNotes'] =
        useCallback(
            async (diagramId) => {
                await flushCollectionPatches('notes');
                await request(`/diagrams/${encodeId(diagramId)}/notes`, {
                    method: 'DELETE',
                });
            },
            [flushCollectionPatches, request]
        );

    const value = useMemo<StorageContext>(
        () => ({
            getConfig,
            updateConfig,
            getDiagramFilter,
            updateDiagramFilter,
            deleteDiagramFilter,
            addDiagram,
            listDiagrams,
            getDiagram,
            updateDiagram,
            deleteDiagram,
            addTable,
            getTable,
            updateTable,
            putTable,
            deleteTable,
            listTables,
            deleteDiagramTables,
            addRelationship,
            getRelationship,
            updateRelationship,
            deleteRelationship,
            listRelationships,
            deleteDiagramRelationships,
            addDependency,
            getDependency,
            updateDependency,
            deleteDependency,
            listDependencies,
            deleteDiagramDependencies,
            addArea,
            getArea,
            updateArea,
            deleteArea,
            listAreas,
            deleteDiagramAreas,
            addCustomType,
            getCustomType,
            updateCustomType,
            deleteCustomType,
            listCustomTypes,
            deleteDiagramCustomTypes,
            addNote,
            getNote,
            updateNote,
            deleteNote,
            listNotes,
            deleteDiagramNotes,
        }),
        [
            getConfig,
            updateConfig,
            getDiagramFilter,
            updateDiagramFilter,
            deleteDiagramFilter,
            addDiagram,
            listDiagrams,
            getDiagram,
            updateDiagram,
            deleteDiagram,
            addTable,
            getTable,
            updateTable,
            putTable,
            deleteTable,
            listTables,
            deleteDiagramTables,
            addRelationship,
            getRelationship,
            updateRelationship,
            deleteRelationship,
            listRelationships,
            deleteDiagramRelationships,
            addDependency,
            getDependency,
            updateDependency,
            deleteDependency,
            listDependencies,
            deleteDiagramDependencies,
            addArea,
            getArea,
            updateArea,
            deleteArea,
            listAreas,
            deleteDiagramAreas,
            addCustomType,
            getCustomType,
            updateCustomType,
            deleteCustomType,
            listCustomTypes,
            deleteDiagramCustomTypes,
            addNote,
            getNote,
            updateNote,
            deleteNote,
            listNotes,
            deleteDiagramNotes,
        ]
    );

    return (
        <storageContext.Provider value={value}>
            {children}
        </storageContext.Provider>
    );
};
