import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
export const personaId = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]+$/u.test(value) && !/\s/u.test(value);
function displayData(value) {
    if (!value || typeof value !== 'object')
        throw new Error('invalid manifest entry');
    const { id, name, description, tags, blind_spots, validation } = value;
    if (!personaId(id) || typeof name !== 'string' || typeof description !== 'string' ||
        !Array.isArray(tags) || !tags.every(tag => typeof tag === 'string') ||
        typeof blind_spots !== 'string' || typeof validation !== 'string') {
        throw new Error('invalid persona display fields');
    }
    return { id, name, description, tags, blind_spots, validation };
}
export function personasDirectory(env = process.env) {
    const candidates = ['../personas/', '../../personas/'].map(path => fileURLToPath(new URL(path, import.meta.url)));
    return env.COUNCIL_PERSONAS_DIR ?? candidates.find(path => existsSync(join(path, 'manifest.json'))) ?? candidates[1];
}
export function loadPersonas(env = process.env) {
    const directory = personasDirectory(env);
    const entries = new Map();
    const read = (path) => new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(path));
    try {
        const { personas } = JSON.parse(read(join(directory, 'manifest.json')));
        if (!Array.isArray(personas))
            throw new Error('expected a personas array');
        for (const [index, value] of personas.entries()) {
            let label = `entry ${index + 1}`;
            try {
                const display = displayData(value);
                label = display.id;
                if (entries.has(display.id))
                    throw new Error('duplicate persona id');
                const body = read(join(directory, display.id, 'SKILL.md'));
                if (!body.trim())
                    throw new Error('empty SKILL.md');
                entries.set(display.id, { display, body, origin: 'bundled' });
            }
            catch (error) {
                console.warn(`[council personas] ${label}: ${error.message}`);
            }
        }
    }
    catch (error) {
        console.warn(`[council personas] ${directory}: ${error.message}`);
    }
    return {
        get: (id) => entries.get(id),
        list: () => [...entries.values()].map(({ display }) => structuredClone(display)),
    };
}
/** Combines registries; earlier registries win on id collisions. */
export function mergePersonaRegistries(...registries) {
    return {
        get: (id) => {
            for (const registry of registries) {
                const entry = registry.get(id);
                if (entry)
                    return entry;
            }
            return undefined;
        },
        list: () => {
            const seen = new Set();
            return registries.flatMap(registry => registry.list()).filter(display => {
                if (seen.has(display.id))
                    return false;
                seen.add(display.id);
                return true;
            });
        },
    };
}
