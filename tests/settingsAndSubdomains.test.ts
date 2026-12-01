import { describe, it, expect } from 'vitest';
import {
    DEFAULT_SETTINGS,
    getTileSubdomains,
    removeLegacyPresets1,
    type PluginSettings,
} from '../src/settings';

describe('CartoDB removal & legacy preset migration', () => {
    it('contains zero CartoDB / cartocdn sources in DEFAULT_SETTINGS', () => {
        expect(DEFAULT_SETTINGS.mapSources.length).toBeGreaterThanOrEqual(4);
        for (const source of DEFAULT_SETTINGS.mapSources) {
            expect(source.name.toLowerCase()).not.toContain('carto');
            expect(source.urlLight.toLowerCase()).not.toContain('carto');
            expect((source.urlDark ?? '').toLowerCase()).not.toContain('carto');
        }
        expect(DEFAULT_SETTINGS.mapSources[0].name).toBe('OpenStreetMap');
        expect(DEFAULT_SETTINGS.mapSources[0].urlLight).toBe(
            'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
        );
        expect(DEFAULT_SETTINGS.mapSources[0].preset).toBe(true);
    });

    it('migrates legacy CartoDB map sources to OpenStreetMap without re-injecting CartoDB', () => {
        const legacy: PluginSettings = structuredClone(DEFAULT_SETTINGS);
        legacy.mapSources = [
            {
                name: 'CartoDB',
                urlLight:
                    'https://{s}.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}{r}.png',
                preset: true,
            },
            {
                name: 'Custom Topo',
                urlLight: 'https://a.tile.opentopomap.org/{z}/{x}/{y}.png',
                maxZoom: 17,
            },
        ];
        legacy.defaultState.chosenMapSource = 0;

        const changed = removeLegacyPresets1(legacy);
        expect(changed).toBe(true);
        expect(legacy.mapSources.some((s) => /carto/i.test(s.name))).toBe(
            false,
        );
        expect(legacy.mapSources.some((s) => /carto/i.test(s.urlLight))).toBe(
            false,
        );
        expect(legacy.mapSources[0].name).toBe('OpenStreetMap');
        expect(legacy.mapSources[0].urlLight).toBe(
            'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
        );
        expect(legacy.mapSources.some((s) => s.name === 'Custom Topo')).toBe(
            true,
        );
    });
});

describe('getTileSubdomains', () => {
    it('returns a/b/c for OpenTopoMap and standard {s} tile templates', () => {
        expect(
            getTileSubdomains(
                'https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png',
            ),
        ).toEqual(['a', 'b', 'c']);
        expect(
            getTileSubdomains(
                'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png',
            ),
        ).toEqual(['a', 'b', 'c']);
    });

    it('returns 0..3 for Google mt{s} templates and mt0..mt3 for Google {s} templates', () => {
        expect(
            getTileSubdomains(
                'https://mt{s}.google.com/vt/lyrs=m&x={x}&y={y}&z={z}',
            ),
        ).toEqual(['0', '1', '2', '3']);
        expect(
            getTileSubdomains(
                'https://{s}.google.com/vt/lyrs=m&x={x}&y={y}&z={z}',
            ),
        ).toEqual(['mt0', 'mt1', 'mt2', 'mt3']);
    });
});
