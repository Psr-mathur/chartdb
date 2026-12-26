import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RemoteStorageProvider } from '../remote-storage-provider';
import { useStorage } from '@/hooks/use-storage';
import type { StorageContext } from '../storage-context';

const makeResponse = (status: number, body?: unknown) =>
    new Response(body === undefined ? null : JSON.stringify(body), {
        status,
        headers:
            body === undefined
                ? undefined
                : { 'Content-Type': 'application/json' },
    });

describe('RemoteStorageProvider', () => {
    let fetchMock: ReturnType<typeof vi.fn>;
    let container: HTMLDivElement;
    let root: Root;

    beforeEach(() => {
        fetchMock = vi.fn();
        vi.stubGlobal('fetch', fetchMock);
        container = document.createElement('div');
        document.body.appendChild(container);
        root = createRoot(container);
    });

    afterEach(() => {
        act(() => {
            root.unmount();
        });
        container.remove();
        vi.unstubAllGlobals();
        vi.useRealTimers();
    });

    const mountStorage = (apiUrl: string, apiKey?: string): StorageContext => {
        let captured: StorageContext | undefined;

        const Consumer: React.FC = () => {
            captured = useStorage();
            return null;
        };

        act(() => {
            root.render(
                <RemoteStorageProvider apiUrl={apiUrl} apiKey={apiKey}>
                    <Consumer />
                </RemoteStorageProvider>
            );
        });

        if (!captured) {
            throw new Error('Failed to capture StorageContext');
        }
        return captured;
    };

    it('normalizes base URL, sends bearer token, and revives Date fields', async () => {
        fetchMock.mockResolvedValueOnce(
            makeResponse(200, {
                id: 'd1',
                name: 'App',
                databaseType: 'postgresql',
                createdAt: '2026-12-26T10:00:00.000Z',
                updatedAt: '2026-12-26T11:00:00.000Z',
            })
        );

        const storage = mountStorage(
            'http://localhost:3001///',
            'secret-token'
        );
        const diagram = await storage.getDiagram('d1', {
            includeTables: true,
        });

        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(fetchMock).toHaveBeenCalledWith(
            'http://localhost:3001/api/v1/diagrams/d1?includeTables=true',
            expect.objectContaining({
                method: 'GET',
                headers: { Authorization: 'Bearer secret-token' },
            })
        );
        expect(diagram?.createdAt).toBeInstanceOf(Date);
        expect(diagram?.updatedAt).toBeInstanceOf(Date);
        expect(diagram?.name).toBe('App');
    });

    it('returns undefined on 404 for get operations', async () => {
        fetchMock.mockResolvedValueOnce(
            makeResponse(404, { error: 'Diagram not found' })
        );

        const storage = mountStorage('http://localhost:3001/api/v1');
        const diagram = await storage.getDiagram('missing');
        expect(diagram).toBeUndefined();
    });

    it('coalesces rapid updateTable patches into a single PATCH request', async () => {
        vi.useFakeTimers();
        fetchMock.mockResolvedValueOnce(makeResponse(200, { id: 't1', x: 30 }));

        const storage = mountStorage('http://localhost:3001');

        const p1 = storage.updateTable({
            id: 't1',
            attributes: { x: 10, name: 'users' },
        });
        const p2 = storage.updateTable({
            id: 't1',
            attributes: { x: 30 },
        });

        expect(fetchMock).not.toHaveBeenCalled();

        await act(async () => {
            await vi.advanceTimersByTimeAsync(150);
            await Promise.all([p1, p2]);
        });

        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(fetchMock).toHaveBeenCalledWith(
            'http://localhost:3001/api/v1/tables/t1',
            expect.objectContaining({
                method: 'PATCH',
                body: JSON.stringify({ x: 30, name: 'users' }),
            })
        );
    });
});
