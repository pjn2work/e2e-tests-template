import { type APIRequestContext } from '@playwright/test';
import { test } from '../fixtures/baseTest';
import { runCleanup } from './cleanup';

export interface CreatedObject {
    /** Set right before the create step — used to delete by name when the test never got the ID. */
    name?: string;
    /** Set from the create step's return value — preferred over the name. */
    id?: string;
}

/**
 * Registers an `afterEach` (in the calling spec file or describe block) that deletes the object the test
 * created, even when the test fails or times out. Returns the object the test fills in.
 *
 * `deleteFn` should return `false` (or throw) when the deletion did not happen; `runCleanup` reports it as a
 * warning, never as a test failure.
 *
 * @example
 * const createdItem = registerCleanup('item', (item, request) =>
 *     new ApiItems(request).deleteItemByIdOrName(item.id, item.name));
 *
 * test('...', async ({ pomItemsPage }) => {
 *     createdItem.name = itemName;
 *     createdItem.id = await pomItemsPage.stepCreateItem(itemName);
 * });
 */
export function registerCleanup(
    kind: string,
    deleteFn: (obj: CreatedObject, request: APIRequestContext) => Promise<unknown>,
): CreatedObject {
    const created: CreatedObject = {};

    test.afterEach(async ({ request }) => {
        const snapshot = { ...created };
        created.name = created.id = undefined;
        if (snapshot.name || snapshot.id) {
            await runCleanup(`delete ${kind} "${snapshot.name ?? snapshot.id}"`, () => deleteFn(snapshot, request));
        }
    });

    return created;
}
