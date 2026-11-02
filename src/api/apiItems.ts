import { ApiClient } from './apiClient';
import { log, logWarn } from '../utils/logging';

/*
 * EXAMPLE API client — shows the conventions; rename/replace it with your app's resources.
 * TODO(template): replace `/items/` with a real endpoint (and add it to `ApiPath` in src/pom/urls.ts).
 */

type Item = { id: string; name: string };

export class ApiItems extends ApiClient {

    /** Finds items whose name matches exactly. */
    async findItemsByName(name: string): Promise<Item[]> {
        const response = await this.get(`/items/?search=${encodeURIComponent(name)}`);
        if (!response.ok()) {
            logWarn(`⚠️ Search items "${name}" failed: HTTP ${response.status()}`);
            return [];
        }
        const data = await response.json();
        return (data.results ?? data ?? []).filter((item: Item) => item.name === name);
    }

    /**
     * Cleanup helper — deletes an item by ID, or by name when the ID is unknown.
     * Contract shared by every cleanup helper: an absent object counts as success (nothing to clean up);
     * returns `false` only when the object exists and could not be deleted. Never throws on HTTP errors.
     */
    async deleteItemByIdOrName(id?: string, name?: string): Promise<boolean> {
        const ids = id ? [id] : name ? (await this.findItemsByName(name)).map(i => i.id) : [];
        let ok = true;
        for (const itemId of ids) {
            log(`🔥[cleanup] Deleting item ${itemId} "${name ?? ''}"`);
            const response = await this.delete(`/items/${itemId}/`);
            if (!response.ok() && response.status() !== 404) {
                logWarn(`⚠️[cleanup] Failed to delete item ${itemId}: HTTP ${response.status()}`);
                ok = false;
            }
        }
        return ok;
    }
}
